import type { Events } from '../cloud/events.ts';
import type { Space } from '../cloud/space.ts';
import type { Op } from '../protocol/messages.ts';
/** Delay before exporting after writes: batches writes before export, reflecting new rows in aggregations within minutes. */
export declare const defaultExportDelay = 60000;
/** Reschedule after export failure: attempt n waits min(maxExportDelay, max(exportDelay, minExportRetry) * 2^(n-1)), retrying until success (platform alarms retry thrown errors at most 6 times). */
export declare const maxExportDelay = 3600000;
/** Default time an alarm run starts export calls in; reschedules immediately if unfinished. */
export declare const defaultExportBudget: number;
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
type ExportChunk = {
    from: string | undefined;
    next: string;
    reset: boolean;
    patch: Op[];
    done: boolean;
};
/**
 * Reads an export chunk resuming from from (position stored at destination, as position() returned it, of any type whatever Exporter declares).
 * If the stored value is not a valid position (corrupted at destination, or returned invalidly by position(), null or another type included),
 * reports an error and falls back to a full export from scratch: throwing would cause the exporter to fail indefinitely.
 * The chunk carries from back unchanged, so the destination's comparison with the value it stored still matches.
 */
export declare function exportChunk(poll: Space['poll'], from: unknown, limit?: number): ExportChunk;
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
    write(chunk: {
        from: string | undefined;
        next: string;
        reset: boolean;
        patch: Op[];
    }): Promise<void>;
};
/**
 * Export options: exporter map (name -> exporter); schedules alarm export exportDelay ms (default 60s) after writes;
 * each alarm starts export calls for up to exportBudget ms (default 10m), and a call failing to answer within exportBudget fails the run.
 */
export type ExportOptions = {
    exporters?: Record<string, Exporter>;
    exportDelay?: number;
    exportBudget?: number;
};
/**
 * Private space object context provided to exports: reads a chunk (omitting user-facing events), registers schedule tasks with deadlines,
 * Syncline internal task name prefix (separated from host application schedule), and user-facing events handler.
 */
type Context = {
    poll: Space['poll'];
    by: (name: string, at: number) => void;
    reserved: string;
    events: Events;
};
/** The object's key-value storage, holding the exporter names known to the previous start under exportersKey. */
type Kv = {
    get<T>(key: string): T | undefined;
    put(key: string, value: unknown): void;
};
/** Scheduled task: executes a step, returning true if unfinished; reschedules on error using exponential backoff. */
type Chore = {
    run: () => Promise<boolean>;
    retry: {
        base: number;
        max: number;
    };
    failed: (error: unknown) => void;
};
/** Exports wired to private space object: schedules a task per exporter after writes, running to completion in alarms. */
export declare class Exports {
    #private;
    constructor(context: Context, { exporters: exports, exportDelay, exportBudget }: ExportOptions);
    /**
     * Schedules exporters added since the previous start (such as by a deploy), which otherwise wait for the next write; the known names
     * are rewritten only when the set changes (starts are frequent; a row write is billed). An empty space (no commits) only records
     * them: there is nothing to export, and its first write schedules every exporter.
     */
    started(empty: boolean, kv: Kv): void;
    /** Schedules export after writes (including sync scope adjustments on open): schedules each exporter at latest exportDelay from now (batching writes); does not advance tasks currently in backoff. */
    written(): void;
    /**
     * Scheduled export task: reports export.failed on error and reschedules with backoff until success; returns undefined for non-export tasks.
     * started is the alarm start timestamp: exporters run concurrently, combined under exportBudget per alarm run.
     */
    chore(key: string, started: number): Chore | undefined;
}
export {};
//# sourceMappingURL=exports.d.ts.map