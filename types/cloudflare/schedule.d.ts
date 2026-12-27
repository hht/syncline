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
type Backoff = {
    base: number;
    max: number;
};
/** Background chore definition: run performs one step (returning true if unfinished); errors report to failed and back off. */
export type Chore = {
    run: () => Promise<boolean>;
    retry: Backoff;
    failed: (error: unknown) => void;
};
type Storage = Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm' | 'deleteAlarm' | 'sync'> & {
    sql: Pick<SqlStorage, 'exec'>;
};
export declare class Schedule {
    #private;
    constructor(storage: Storage);
    /** Schedules chore name to run no later than at epoch ms, preserving earlier scheduled times or active backoff; replaces a lease. */
    by(name: string, at: number): void;
    /**
     * Schedules chore name like {@link by} but keeps a lease, for work found pending when the object starts, and only then, as a run under
     * way would end the lease and the entry with it: a leased entry runs when its lease ends, and on a restart it may be the very task
     * whose reset restarted the object.
     */
    ensure(name: string, at: number): void;
    /** Reschedules chore name unconditionally to at epoch ms, resetting any active failure backoff. */
    at(name: string, at: number): void;
    cancel(name: string): void;
    /** Returns the scheduled epoch ms for chore name, or undefined if not scheduled. */
    when(name: string): number | undefined;
    /** Schedules an integrator chore due no later than at epoch ms; returns re-arming the alarm, for the object to hold with waitUntil. */
    own(name: string, at: number): Promise<void>;
    /** Cancels an integrator chore by name; returns re-arming the alarm, for the object to hold with waitUntil. */
    disown(name: string): Promise<void>;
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
    run(chores: (name: string) => Chore | undefined, scheduled: (name: string) => void | Promise<void>, time?: number): Promise<void>;
    /**
     * Arms the alarm for the earliest entry in _syncline_schedule, or deletes the alarm if none remain. Arms no earlier than a millisecond
     * after the latest run's time: Cloudflare sets a past time to now, and the run for a time that sets that same time, until the runtime
     * ends it after the handler returns, is never followed by another, leaving the alarm stored but never run. That time is past, so the
     * floor delays an entry by a millisecond at most and is the same for every call, never moving the alarm later write after write.
     * @see https://github.com/cloudflare/workerd/issues/7915
     */
    arm(): Promise<void>;
}
/** Reserved prefix for internal Syncline chores in _syncline_schedule. */
export declare const reserved = "syncline:";
export {};
//# sourceMappingURL=schedule.d.ts.map