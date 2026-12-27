import type { Events } from '../cloud/events.ts';
import { lease, maxAlarm } from '../cloud/limits.ts';
import { decodePosition } from '../cloud/position.ts';
import type { Space } from '../cloud/space.ts';
import { withTimeout } from '../cloud/timeout.ts';
import { report } from '../listeners.ts';
import type { Op } from '../protocol/messages.ts';
import { isRecord } from '../protocol/parse.ts';

/** Approximate character budget per exported chunk: exporters process one chunk at a time (e.g. writing to D1); smaller chunks remain fast. */
const exportChars = 500_000;

/** Delay before exporting after writes: batches writes before export, reflecting new rows in aggregations within minutes. */
export const defaultExportDelay = 60_000;

/** Reschedule after export failure: attempt n waits min(maxExportDelay, max(exportDelay, minExportRetry) * 2^(n-1)), retrying until success (platform alarms retry thrown errors at most 6 times). */
export const maxExportDelay = 3_600_000;

/** Default time an alarm run starts export calls in; reschedules immediately if unfinished. */
export const defaultExportBudget = 10 * 60_000;

/**
 * Time an alarm run keeps after its last export call may end, to record the outcome and arm the next alarm before the platform's
 * wall-time limit (the schedule's lease) ends the run.
 */
const leaseMargin = 60_000;

/**
 * Longest export budget: a chunk starting at its end still has a margin's time for its calls together, position() and write() (a
 * D1 statement takes at most 30 seconds), and the run another margin after that, so the end of the run does not fail a chunk the
 * budget just started.
 * @see https://developers.cloudflare.com/d1/platform/limits/
 */
const maxExportBudget = lease - 2 * leaseMargin;

/** Least backoff after a failed export, so exports running right after writes (exportDelay 0) do not retry a failing destination at once. */
const minExportRetry = 1000;

/**
 * How continuous export (cross-DO aggregations, analytics, etc.) resumes: an exporter acts as an external consumer.
 * Its export progress (position) is stored at the destination in the same transaction as the exported results,
 * rather than tracked by Syncline. Each run first queries the destination for its stored position, then reads
 * the next chunk using the same reader as device pulls (across all synced tables; full snapshot on first run, starting
 * with clear). If the position is not on the current history (point-in-time recovery or log truncation), it delivers
 * a fresh full snapshot starting with clear, marked as reset: the exporter discards previously exported rows for this space
 * and re-exports from scratch.
 * Position is the reader position, opaque to exporters.
 * Exports run via alarms after writes (Exports, background tasks wired to the private space object); exporters run concurrently
 * within a time budget per alarm, retrying indefinitely with exponential backoff on errors.
 * What it shouldn't know: how chunks are computed, where data is exported to, how alarms are scheduled.
 * @see https://kafka.apache.org/36/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html (Storing Offsets Outside Kafka)
 */

/** Export chunk: from is the resume position stored at destination, next is the position after processing, done indicates caught up to latest version. */
type ExportChunk = { from: string | undefined; next: string; reset: boolean; patch: Op[]; done: boolean };

/**
 * Reads an export chunk resuming from from (position stored at destination, as position() returned it, of any type whatever Exporter declares).
 * If the stored value is not a valid position (corrupted at destination, or returned invalidly by position(), null or another type included),
 * reports an error and falls back to a full export from scratch: throwing would cause the exporter to fail indefinitely.
 * The chunk carries from back unchanged, so the destination's comparison with the value it stored still matches.
 */
export function exportChunk(poll: Space['poll'], from: unknown, limit = exportChars): ExportChunk {
  const position = typeof from === 'string' ? from : undefined;
  if (from !== undefined && !(position !== undefined && decodePosition(position))) {
    const shown = position === undefined ? `not text (${from === null ? 'null' : typeof from})` : position.slice(0, 200);
    report(new Error(`Syncline: Unrecognized export position, resuming with full export from scratch: ${shown}`));
  }
  const { ops, next, done } = poll(position, limit);
  // Destination has a stored position (previously exported or mid-snapshot) but receiving a fresh full snapshot (starting with clear): position is off current history (point-in-time recovery or log truncation) or unrecognized; invalidate previously exported state.
  return { from: from as string | undefined, next, reset: from !== undefined && ops[0]?.op === 'clear', patch: ops, done };
}

/**
 * An exporter (cross-DO aggregation, analytics, etc.) acting as a separate consumer:
 * position returns the stored resume position at destination (the next saved alongside previous write, or undefined before first export);
 * write receives a chunk of changes (current row values, full snapshot initial chunk starting with clear, drop operations for tables and columns exiting sync scope).
 * Must write changes and save next in a single destination transaction, only writing if the stored position still matches from, or
 * only while a claim position made is the latest (ensuring delayed timed-out calls or overlapping retries do not overwrite newer
 * progress);
 * reset chunks (first chunk of a fresh full snapshot) discard previously exported rows for this space before writing.
 * Throws on failure; the next run redelivers a chunk from the same position, read from the space as it is then (identical if it did not
 * change).
 */
export type Exporter = {
  position(): Promise<string | undefined>;
  write(chunk: { from: string | undefined; next: string; reset: boolean; patch: Op[] }): Promise<void>;
};

/**
 * Export options: exporter map (name -> exporter); schedules alarm export exportDelay ms (default 60s) after writes;
 * each alarm starts export calls for up to exportBudget ms (default 10m), and a call failing to answer within exportBudget fails the run.
 */
export type ExportOptions = { exporters?: Record<string, Exporter>; exportDelay?: number; exportBudget?: number };

/**
 * Private space object context provided to exports: reads a chunk (omitting user-facing events), registers schedule tasks with deadlines,
 * Syncline internal task name prefix (separated from host application schedule), and user-facing events handler.
 */
type Context = { poll: Space['poll']; by: (name: string, at: number) => void; reserved: string; events: Events };

/** The object's key-value storage, holding the exporter names known to the previous start under exportersKey. */
type Kv = { get<T>(key: string): T | undefined; put(key: string, value: unknown): void };

const exportersKey = 'syncline:exporters';

/** Scheduled task: executes a step, returning true if unfinished; reschedules on error using exponential backoff. */
type Chore = { run: () => Promise<boolean>; retry: { base: number; max: number }; failed: (error: unknown) => void };

// Export timed out: destination did not respond before deadline; terminates alarm and retries with backoff.
const timedOut = 'Export timed out: Destination did not respond in time';

/** Exports wired to private space object: schedules a task per exporter after writes, running to completion in alarms. */
export class Exports {
  readonly #context: Context;
  readonly #exports: Record<string, Exporter>;
  readonly #delay: number;
  readonly #budget: number;
  readonly #prefix: string;

  constructor(
    context: Context,
    { exporters: exports = {}, exportDelay = defaultExportDelay, exportBudget = defaultExportBudget }: ExportOptions,
  ) {
    const callable = (exporter: Exporter) => typeof exporter?.position === 'function' && typeof exporter.write === 'function';
    if (!(isRecord(exports) && Object.values(exports).every(callable)))
      throw new TypeError('exporters must be a record of exporters, each with position and write functions');
    // Each name becomes a schedule entry: SQLite stores a lone surrogate as-is and reads it back replaced, so that entry would never match its row.
    const malformed = Object.keys(exports).find((name) => !name.isWellFormed());
    if (malformed !== undefined) throw new Error(`exporters names must be well-formed text (no lone surrogates): ${malformed}`);
    // A delay that is not a finite number stores no time to run at; a budget past the margin lets a call outlive the run.
    // The time an export runs at is stored for the alarm, which Cloudflare refuses past maxAlarm
    if (!(typeof exportDelay === 'number' && exportDelay >= 0 && Date.now() + exportDelay <= maxAlarm))
      throw new Error(`exportDelay must be milliseconds of at least 0 that from now fit an alarm (before 2262): ${String(exportDelay)}`);
    // A string such as an environment variable would compare as a number but add as text
    if (!(typeof exportBudget === 'number' && exportBudget > 0 && exportBudget <= maxExportBudget))
      throw new Error(`exportBudget must be more than 0 and at most ${maxExportBudget} milliseconds: ${String(exportBudget)}`);
    this.#context = context;
    this.#exports = exports;
    this.#delay = exportDelay;
    this.#budget = exportBudget;
    this.#prefix = `${context.reserved}export:`;
  }

  /**
   * Schedules exporters added since the previous start (such as by a deploy), which otherwise wait for the next write; the known names
   * are rewritten only when the set changes (starts are frequent; a row write is billed). An empty space (no commits) only records
   * them: there is nothing to export, and its first write schedules every exporter.
   */
  started(empty: boolean, kv: Kv) {
    const names = Object.keys(this.#exports);
    const known = new Set(kv.get<string[]>(exportersKey));
    const added = names.filter((name) => !known.has(name));
    if (!empty) for (const name of added) this.#context.by(this.#prefix + name, Date.now() + this.#delay);
    if (added.length > 0 || known.size !== names.length) kv.put(exportersKey, names);
  }

  /** Schedules export after writes (including sync scope adjustments on open): schedules each exporter at latest exportDelay from now (batching writes); does not advance tasks currently in backoff. */
  written() {
    for (const name of Object.keys(this.#exports)) this.#context.by(this.#prefix + name, Date.now() + this.#delay);
  }

  /**
   * Scheduled export task: reports export.failed on error and reschedules with backoff until success; returns undefined for non-export tasks.
   * started is the alarm start timestamp: exporters run concurrently, combined under exportBudget per alarm run.
   */
  chore(key: string, started: number): Chore | undefined {
    const name = key.slice(this.#prefix.length);
    // Own names only: an exporter removed since may have been named as something every object inherits, such as toString
    const exporter = key.startsWith(this.#prefix) && Object.hasOwn(this.#exports, name) ? this.#exports[name] : undefined;
    return (
      exporter && {
        run: () => this.#exportTo(exporter, started),
        retry: { base: Math.max(this.#delay, minExportRetry), max: maxExportDelay },
        failed: (error) =>
          this.#context.events({ type: 'export.failed', name, reason: error instanceof Error ? error.message : String(error) }),
      }
    );
  }

  /**
   * Drives an exporter until caught up: queries stored position per chunk and delivers the next chunk.
   * Starts a chunk (its position read and write) only within the budget from `started`, the alarm start: returns true once it ends
   * (reschedules immediately), so a chunk running past it finishes and counts. Each call may take up to the budget, and none outlives
   * the alarm run.
   * Returns false when caught up (stops scheduling); throws on error (including calls not answering in time), reporting export.failed
   * and rescheduling with backoff.
   */
  async #exportTo(exporter: Exporter, started: number) {
    const deadline = started + this.#budget;
    const end = started + lease - leaseMargin;
    const timed = <T>(call: Promise<T>) => withTimeout(call, Math.min(this.#budget, end - Date.now()), timedOut);
    for (;;) {
      if (Date.now() >= deadline) return true;
      const chunk = exportChunk(this.#context.poll, await timed(exporter.position()));
      // Deliver empty chunks (already caught up) to exporter so position advances.
      await timed(exporter.write({ from: chunk.from, next: chunk.next, reset: chunk.reset, patch: chunk.patch }));
      if (chunk.done) return false;
    }
  }
}
