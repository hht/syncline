import { DurableObject } from 'cloudflare:workers';
import { type Events } from '../cloud/events.ts';
import type { Round } from '../cloud/shared.ts';
import type { ServerWrite } from '../cloud/transaction.ts';
import { type Schema } from '../tables/table-definitions.ts';
import type { Validation } from '../tables/validation.ts';
import { ScheduledObject } from './scheduled-object.ts';
import { type SharedDefinition } from './shared-forward.ts';
export { forwardShared, type SharedDefinition, type SharedIdentity, SynclineSharedEntry } from './shared-forward.ts';
type SharedOptions<Env> = SharedDefinition & {
    /** Broadcast shard Durable Object namespace for this shared space. */
    broadcast: (env: Env) => DurableObjectNamespace<SynclineBroadcast>;
    /** Cloud tables as on {@link SynclineSpace}: synced tables with cloud-only columns, and cloud-only tables; bucket rule filters may use cloud-only columns. */
    cloud?: Schema;
    /** Standard Schema definitions used to validate server writes. */
    validation?: Validation;
    /** Event callback for pulls, resets, and failed broadcast notices. */
    onEvent?: Events;
    /** Retired tables and columns excluded from sync. */
    retired?: string[];
};
/**
 * Shared space Durable Object: written only by the server (`mutate`), read-only for devices; entered only via {@link SynclineSharedEntry} for pulls and {@link SynclineBroadcast} for live notifications.
 * Integrators subclass it and pass the definition (tables and bucket rules, shared with the entry Worker); `mutate`, `schedule`, and `unschedule` are instance properties like on {@link SynclineSpace} and cannot be called over RPC.
 * Alarms are managed here: fanout delivery and integrator timers are registered in the schedule table; subclasses must not override `alarm`—register timers via `schedule` and handle them in `scheduled`.
 */
export declare class SynclineSharedSpace<Env = unknown> extends ScheduledObject<Env> {
    #private;
    /** Initializes tables, bucket rules, indexes, upkeep chores, and fanout delivery from `options` (see {@link SharedOptions}). */
    constructor(ctx: DurableObjectState, env: Env, options: SharedOptions<Env>);
    /** Handles HTTP pull requests: query parameters in URL, subscription in forwarded request headers. */
    fetch(request: Request): Promise<Response>;
    /** Returns the latest empty round for broadcast shards to catch up out-of-sync client cookies. */
    latest(): Round;
    /**
     * Executes a server write: called from integrator methods, commits synchronously, and dispatches the round in parallel to all broadcast shards,
     * awaiting delivery of a round covering this commit; rolls back and rethrows on execution error.
     * `write` must run synchronously: one returning a Promise (an async function) throws and rolls back, as does any `tx` call after `write` returns.
     * Throwing does not guarantee the write was not committed (for example, if the actor is reset after committing while delivering notices), so retries must be idempotent.
     * Schedules a retry only when a shard did not take its round. A delivery cut by a reset of the object (deploy or timeout) resumes from the
     * persisted version when the object next starts, on any request or at the hourly wakeup at the latest: the commit and the persisted version
     * already record that it is owed, and arming an alarm before every delivery would bill each write 4 more rows.
     */
    protected readonly mutate: <R>(write: ServerWrite<R>) => Promise<void>;
    /** Executes due background upkeep chores, fanout redelivery, periodic wakeups, and integrator callbacks. */
    alarm(info?: AlarmInvocationInfo): Promise<void>;
}
/** Broadcast shard Durable Object: bridges hibernatable WebSockets to {@link Broadcast} in memory. */
export declare class SynclineBroadcast<Env = unknown> extends DurableObject<Env> {
    #private;
    constructor(ctx: DurableObjectState, env: Env, shared: DurableObjectNamespace<SynclineSharedSpace>, onEvent?: Events);
    fetch(request: Request): Promise<Response>;
    webSocketMessage(socket: WebSocket): void;
    notify(round: Round): Promise<void>;
    /** Closes expired connections and schedules alarms for upcoming expiries. */
    alarm(): Promise<void>;
}
//# sourceMappingURL=shared.d.ts.map