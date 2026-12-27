import { lease, maxAlarm } from '../cloud/limits.ts';
import { report } from '../listeners.ts';

/**
 * Multiplexes chores and integrator callbacks onto a single Durable Object alarm:
 * rows in _syncline_schedule track execution times and failure counts; the alarm is always set for the earliest due time, or a millisecond
 * after the latest alarm run's time if that is later.
 * Times are stored truncated to whole milliseconds, as Cloudflare holds the alarm: a fraction would never equal the alarm, rewriting it on
 * every arm.
 * Chores execute one step per alarm: incomplete chores reschedule immediately, while errors trigger exponential backoff until success.
 * Integrator callbacks run via scheduled, with errors logged without blocking other tasks.
 * Laws, proven for the Lean definitions `Schedule.step` and `Schedule.alarm`: an entry goes only as it is cancelled, or as a run ends that
 * began after it was last scheduled; arming sets an alarm if there is an entry, no later than the earliest is due or a millisecond past
 * the latest run's time; and a task that keeps resetting the object starts at most three times a day in a row, while every other due task
 * gets its turn. Not proven: that whoever changes the schedule arms the alarm.
 * @see https://developers.cloudflare.com/durable-objects/api/alarms/
 */

/** Backoff configuration after failure: wait min(max, base * 2^(n-1)) milliseconds after consecutive failure n. */
type Backoff = { base: number; max: number };

/** Background chore definition: run performs one step (returning true if unfinished); errors report to failed and back off. */
export type Chore = { run: () => Promise<boolean>; retry: Backoff; failed: (error: unknown) => void };

type Storage = Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm' | 'deleteAlarm' | 'sync'> & { sql: Pick<SqlStorage, 'exec'> };

export class Schedule {
  readonly #storage: Storage;
  /** Time of the latest alarm run, if the runtime gave it: kept after the run, since the runtime ends it only after the handler returns. */
  #ran: number | undefined;

  constructor(storage: Storage) {
    this.#storage = storage;
  }

  /** Schedules chore name to run no later than at epoch ms, preserving earlier scheduled times or active backoff; replaces a lease. */
  by(name: string, at: number) {
    this.#schedule(name, at, true);
  }

  /**
   * Schedules chore name like {@link by} but keeps a lease, for work found pending when the object starts, and only then, as a run under
   * way would end the lease and the entry with it: a leased entry runs when its lease ends, and on a restart it may be the very task
   * whose reset restarted the object.
   */
  ensure(name: string, at: number) {
    this.#schedule(name, at, false);
  }

  #schedule(name: string, at: number, release: boolean) {
    this.#storage.sql.exec(
      // Avoid updating unchanged rows to minimize billed SQLite row writes on opens and writes.
      'INSERT INTO _syncline_schedule (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at, failures = 0 WHERE (failures = ? AND ?) OR (failures = 0 AND excluded.at < at)',
      name,
      Math.trunc(at),
      leased,
      release ? 1 : 0,
    );
  }

  /** Reschedules chore name unconditionally to at epoch ms, resetting any active failure backoff. */
  at(name: string, at: number) {
    this.#storage.sql.exec(
      // Writes nothing when the entry already holds this time with no backoff: replacing the row would bill it and its index row again.
      'INSERT INTO _syncline_schedule (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at, failures = 0, resets = 0 WHERE at <> excluded.at OR failures <> 0 OR resets <> 0',
      name,
      Math.trunc(at),
    );
  }

  cancel(name: string) {
    this.#storage.sql.exec('DELETE FROM _syncline_schedule WHERE name = ?', name);
  }

  /** Returns the scheduled epoch ms for chore name, or undefined if not scheduled. */
  when(name: string) {
    const [row] = this.#storage.sql.exec('SELECT at FROM _syncline_schedule WHERE name = ?', name).toArray();
    return row ? Number(row.at) : undefined;
  }

  /** Schedules an integrator chore due no later than at epoch ms; returns re-arming the alarm, for the object to hold with waitUntil. */
  own(name: string, at: number) {
    this.#check(name);
    // SQLite stores a lone surrogate as-is and reads it back replaced, so the entry would never match its own row again.
    if (!name.isWellFormed()) throw new Error(`Schedule name must be well-formed text (no lone surrogates): ${name}`);
    // Cloudflare refuses an alarm before 1, which it truncates to whole milliseconds, or past 2262: stored, the time would fail arming the
    // alarm on every start of the object.
    if (!(typeof at === 'number' && at >= 1 && at <= maxAlarm))
      throw new Error(`Schedule time must be epoch milliseconds of at least 1 and at most ${maxAlarm}: ${String(at)}`);
    this.by(name, at);
    return this.arm();
  }

  /** Cancels an integrator chore by name; returns re-arming the alarm, for the object to hold with waitUntil. */
  disown(name: string) {
    this.#check(name);
    this.cancel(name);
    return this.arm();
  }

  #check(name: string) {
    if (typeof name !== 'string') throw new TypeError(`Schedule name must be a string: ${String(name)}`);
    if (name.startsWith(reserved)) throw new Error(`Schedule name must not start with ${reserved}: ${name}`);
  }

  /**
   * Executes all due chores and scheduled tasks concurrently when an alarm fires:
   * Syncline chores run via chores (stepping, rescheduling, or backing off on error); integrator tasks run via scheduled.
   * Leases due entries (moving them to the end of the lease, marked leased) rather than deleting them: if the actor resets mid-run,
   * the entry survives and the alarm re-armed on restart runs it again after the lease. The lease is committed before any task runs,
   * since a reset rolls back writes not yet committed, including those of a task that never yields. Scheduling during the run replaces
   * the lease; an entry is deleted on completion only if it still holds its lease. Then arms the alarm (see arm).
   * An entry whose earlier run never finished may be what reset the object: it runs alone, so the tasks due with it are not cut off
   * again; after resetLimit such runs in a row it waits a day instead and is reported, so a task that never fits resets the object
   * once a day rather than every lease.
   * `time` is the time of the alarm being run, as the runtime gives it (see arm).
   * @see https://developers.cloudflare.com/durable-objects/api/storage-api/#sync
   */
  async run(chores: (name: string) => Chore | undefined, scheduled: (name: string) => void | Promise<void>, time?: number) {
    this.#ran = time;
    const now = Date.now();
    const due = this.#storage.sql
      .exec('SELECT name, failures, resets FROM _syncline_schedule WHERE at <= ? ORDER BY resets, name', now)
      .toArray()
      // An entry still leased here was orphaned by a reset: its backoff count is gone, so it runs as a first attempt.
      .map(({ name, failures, resets }) => ({ name: String(name), failures: Math.max(0, Number(failures)), resets: Number(resets) }));
    const suspect = due.find(({ resets }) => resets > 0);
    if (suspect && suspect.resets >= resetLimit) {
      this.#storage.sql.exec(
        'UPDATE _syncline_schedule SET at = ?, failures = max(failures, 1), resets = ? WHERE name = ?',
        now + resetPause,
        resetLimit - 1,
        suspect.name,
      );
      const error = new Error(
        `${suspect.name} reset the object ${resetLimit} times in a row (exceeding the CPU limit, configurable with limits.cpu_ms, or hanging); retrying in a day`,
      );
      if (suspect.name.startsWith(reserved)) chores(suspect.name)?.failed(error);
      else report(error);
      await this.arm();
      return;
    }
    const batch = suspect ? [suspect] : due;
    for (const { name } of batch)
      this.#storage.sql.exec(
        'UPDATE _syncline_schedule SET at = ?, failures = ?, resets = resets + 1 WHERE name = ?',
        now + lease,
        leased,
        name,
      );
    await this.#storage.sync();
    await Promise.all(
      batch.map(async ({ name, failures }) => {
        try {
          await (name.startsWith(reserved) ? this.#chore(name, failures, chores(name)) : this.#scheduled(name, scheduled));
        } finally {
          // The run finished, so it did not reset the object; only a row it rescheduled is left to clear.
          this.#storage.sql.exec('DELETE FROM _syncline_schedule WHERE name = ? AND failures = ?', name, leased);
          this.#storage.sql.exec('UPDATE _syncline_schedule SET resets = 0 WHERE name = ? AND resets > 0', name);
        }
      }),
    );
    // Every way out of a run arms: a request arming after the runtime took up the run, before it started, may have set the run's own time.
    await this.arm();
  }

  async #chore(name: string, failures: number, chore: Chore | undefined) {
    if (!chore) return;
    try {
      if (await chore.run()) this.by(name, Date.now());
    } catch (error) {
      chore.failed(error);
      this.#storage.sql.exec(
        'INSERT OR REPLACE INTO _syncline_schedule (name, at, failures) VALUES (?, ?, ?)',
        name,
        Math.trunc(Date.now() + doubling(chore.retry, failures + 1)),
        failures + 1,
      );
    }
  }

  async #scheduled(name: string, scheduled: (name: string) => void | Promise<void>) {
    try {
      await scheduled(name);
    } catch (error) {
      report(error);
    }
  }

  /**
   * Arms the alarm for the earliest entry in _syncline_schedule, or deletes the alarm if none remain. Arms no earlier than a millisecond
   * after the latest run's time: Cloudflare sets a past time to now, and the run for a time that sets that same time, until the runtime
   * ends it after the handler returns, is never followed by another, leaving the alarm stored but never run. That time is past, so the
   * floor delays an entry by a millisecond at most and is the same for every call, never moving the alarm later write after write.
   * @see https://github.com/cloudflare/workerd/issues/7915
   */
  async arm() {
    const current = await this.#storage.getAlarm();
    // Read after the wait: a later call in the same turn changes the schedule, and its own arm compares against the alarm as it was before this one writes.
    const [row] = this.#storage.sql.exec('SELECT min(at) AS at FROM _syncline_schedule').toArray();
    const earliest = row?.at === null || row?.at === undefined ? undefined : Number(row.at);
    const at = earliest === undefined || this.#ran === undefined ? earliest : Math.max(earliest, this.#ran + 1);
    if (at === undefined) {
      if (current !== null) await this.#storage.deleteAlarm();
    } else if (current !== at) await this.#storage.setAlarm(at);
  }
}

/** Failure count marking a leased entry (a running entry, or one orphaned by a reset mid-run). */
const leased = -1;

/** Unfinished runs in a row after which an entry waits resetPause instead of its lease before running again. */
const resetLimit = 3;
const resetPause = 86_400_000;

/** Reserved prefix for internal Syncline chores in _syncline_schedule. */
export const reserved = 'syncline:';

const doubling = ({ base, max }: Backoff, failures: number) => Math.min(max, base * 2 ** (failures - 1));
