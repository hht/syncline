import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Events } from '../cloud/events.ts';
import type { SpaceChecksum } from '../cloud/pulls.ts';
import { type Quota } from '../cloud/server.ts';
import { Space } from '../cloud/space.ts';
import type { ServerWrite } from '../cloud/transaction.ts';
import { type Change } from '../protocol/messages.ts';
import { type Schema } from '../tables/table-definitions.ts';
import type { Validation } from '../tables/validation.ts';
import { type Chore } from './schedule.ts';
import { ScheduledObject } from './scheduled-object.ts';
/**
 * `first`, then each answer `rest` produces, each given only once `storage` has confirmed the writes before it: a runtime holds a
 * response until the writes before it are confirmed, but not the bytes a stream produces after it, so each later answer, read when
 * asked for, waits for the writes it may have read. Returning returns `rest`, whether or not an answer was asked for yet.
 * @see https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/http.c++#L1527-L1534
 * @see https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/actor-state.c++#L788-L802
 */
export declare function confirmed(first: string, rest: Iterator<string>, storage: Pick<DurableObjectStorage, 'sync'>): {
    next(): Promise<IteratorResult<string, any>>;
    return(): Promise<{
        value: undefined;
        done: true;
    }>;
};
/**
 * SpaceOptions configuration:
 * - cloud: cloud-only tables, and synced tables declared again with cloud-only columns added (keeping every synced column, its storage
 *   type and default, and the primary key);
 * - retired: permanently removed table and column names ("table.column") excluded from sync;
 * - validation: Standard Schema definitions validating pushed and server writes;
 * - readOnly: server-write-only synced tables; client mutations touching them are held;
 * - onEvent: callback for held writes, failed pushes, resets, closed connections, and chunks;
 * - writeQuota: client mutation rate limiter (Quota: refill rate and burst capacity);
 * - dailyWrites: UTC daily cap on billed SQLite row writes from client pushes;
 * - connections: maximum concurrent connections (default 32), evicting the oldest when exceeded.
 */
export type SpaceOptions = {
    cloud?: Schema;
    retired?: string[];
    readOnly?: SQLiteTable[];
    validation?: Validation;
    onEvent?: Events;
    writeQuota?: Quota;
    dailyWrites?: number;
    connections?: number;
};
/** Context provided to pluggable background chores: poll function, schedule table registrar, reserved prefix, and events callback. */
type ChoreContext = {
    poll: Space['poll'];
    by: (name: string, at: number) => void;
    reserved: string;
    events: Events;
};
/** Pluggable cloud features: checksum computes range verification digests; chores registers background maintenance tasks like exports. */
export type Features = {
    checksum?: SpaceChecksum;
    chores: (context: ChoreContext) => {
        started(empty: boolean, kv: Pick<SyncKvStorage, 'get' | 'put'>): void;
        written(): void;
        chore(name: string, started: number): Chore | undefined;
    };
};
/**
 * Base Durable Object for a private space (core without pluggable features; integrators subclass {@link SynclineSpace}):
 * connects Worker requests and hibernatable WebSockets to {@link Server}; subclasses pass the synced tables.
 * Entered only via {@link forward}: requests carry the verified expiration timestamp and space name from the entry Worker.
 * Integrator methods (`mutate`, `truncate`, `held`, `resubmit`, `schedule`, `unschedule`) are instance properties (not on the prototype):
 * Workers RPC only exposes prototype methods, so these cannot be called over RPC and must be invoked inside authenticated methods.
 * Alarms are managed here: feature chores (such as exports) and integrator timers are registered in the schedule table;
 * subclasses must not override `alarm`—register timers via `schedule` and handle them in `scheduled`.
 * What it should not know: how identities are verified, integrator business logic, or how tables are defined.
 * @see https://developers.cloudflare.com/durable-objects/best-practices/websockets/
 * @see https://developers.cloudflare.com/workers/runtime-apis/rpc/visibility/ (instance properties are not exposed over RPC)
 * @see https://github.com/cloudflare/partykit/tree/main/packages/partyserver
 */
export declare class SpaceObject<Env = unknown> extends ScheduledObject<Env> {
    #private;
    constructor(ctx: DurableObjectState, env: Env, schema: Schema, options: SpaceOptions, { checksum, chores }: Features);
    /** Handles incoming requests: upgrades WebSockets and serves POST pull requests. */
    fetch(request: Request): Promise<Response>;
    /**
     * Receives WebSocket text messages. Does not implement `webSocketClose`: client Close frames are auto-replied by the runtime,
     * requiring the integrator's compatibility date to enable `web_socket_auto_reply_to_close`.
     * @see https://developers.cloudflare.com/workers/configuration/compatibility-flags/
     */
    webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void;
    /**
     * Executes a server write (imports, payment webhooks, etc., bypassing devices): called from integrator methods, runs synchronously,
     * and broadcasts notifications to all connected devices; rolls back and rethrows on error.
     * Bound each write (e.g. batch imports to a few thousand rows): platform storage operations have a timeout that resets the actor
     * and returns an error to the caller even if the write already committed, so retries must be idempotent (`tx.insert` only inserts missing rows).
     * Cannot be called over RPC because functions become async stubs across RPC boundaries while `write` must run synchronously.
     * A `write` returning a Promise (an async function) throws and rolls back, as does any `tx` call after `write` returns.
     * @see https://developers.cloudflare.com/durable-objects/observability/troubleshooting/ (storage operation exceeded timeout)
     */
    protected readonly mutate: <R>(write: ServerWrite<R>) => void;
    /**
     * Truncates the space's history of changes now: down to about 3/4 of the cap, as upkeep does once the history passes it, even below
     * the cap; or with `toLatest` up to the latest write, such as after a bulk import's last write. It runs in one go, committed with the
     * writes made before it with no `await` in between, so a reset, such as past the CPU limit, keeps none of them. Devices whose last sync
     * is older than the history kept, and full downloads and exports that started before it, then start over in full, keeping pending
     * writes. Bills about one row written per commit deleted. Throws a TypeError for options other than `{ toLatest?: boolean }` as a plain
     * object, and an Error inside a write, such as within `mutate`'s callback.
     * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ (writes with no intervening await commit atomically)
     */
    protected readonly truncate: (options?: {
        toLatest?: boolean;
    }) => void;
    /** Returns held writes (awaiting repair): unexecutable client pushes with their raw changes, reason, commit version, and timestamp; returns at most `limit` items after version `after`. */
    protected readonly held: (batch?: {
        limit?: number;
        after?: number;
    }) => ({
        client: string;
        id: number;
        reason: string;
    } & {
        version: number;
        at: number;
        changes: unknown;
    })[];
    /** Resubmits a held write after fixing data or code; defaults to the original changes if `changes` is omitted. Clears the held entry and notifies online devices on success, or throws if still unexecutable or no longer held. */
    protected readonly resubmit: (client: string, id: number, changes?: Change[]) => void;
    /**
     * Executes due background upkeep chores, pluggable tasks, and integrator callbacks when an alarm fires.
     * @see https://developers.cloudflare.com/durable-objects/api/alarms/
     */
    alarm(info?: AlarmInvocationInfo): Promise<void>;
    /**
     * Point-in-time recovery: stages a restore to a bookmark within the last 30 days and aborts the object in the same call, so the
     * restart applies it and closes every connection, which keeps in-flight mutations out of the restored history. Staging and the abort
     * share one call: a restore staged by a call that never restarted the object would apply at whatever restarts it next, discarding the
     * writes accepted meanwhile, and Cloudflare refuses to stage another over it ("already been scheduled"). A refused restore restarts the
     * object anyway, applying the staged one, with another reason, so restoreSpace rejects and the next call restores to `at`.
     * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ for PITR API
     * @see https://developers.cloudflare.com/durable-objects/api/state/ for abort
     */
    restore(at: number): Promise<void>;
    /**
     * Deletes all of the object's storage (rows, history, write IDs, background tasks, and the subclass's own tables and key-value data),
     * then aborts the actor: the running space and its connections still refer to the deleted tables, so the restart rebuilds an empty
     * space. On Cloudflare, aborting before the deletion is flushed discards it and leaves every row in place, while the local runtime
     * keeps it either way. A restore staged and not yet applied, such as by a restoreSpace call running at the same time, applies at the
     * restart and brings the rows back: the abort then gives a different reason, which eraseSpace rejects with.
     * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ for deleteAll, sync, and bookmarks
     * @see https://developers.cloudflare.com/durable-objects/api/state/ for abort
     */
    erase(): Promise<void>;
}
/**
 * Restores a private space to a point in time within the last 30 days:
 * stages the bookmark and restarts the Durable Object actor in one call.
 * Disconnected devices reconnect, full-pull (refetch), and push preserved pending writes across the version jump.
 * Rejects when the restore may not have applied, such as when the call may not have reached the object, or a restore staged by an
 * earlier call, or by a concurrent call to another time, applied instead; calling again restores to `at`.
 */
export declare function restoreSpace<T extends SpaceObject>(namespace: DurableObjectNamespace<T>, name: string, at: number): Promise<void>;
/**
 * Erases a private space: deletes everything it stores in the cloud and restarts its Durable Object, closing every connection.
 * Devices that reconnect download everything again, now empty. Writes still pending on a device upload again while its token is
 * accepted, so refuse the user's tokens first. Exporter destinations keep their rows until the space is written again.
 * {@link restoreSpace} can bring the space back for 30 days. Rejects when the space may not be erased, such as when the call may not
 * have reached the object or a restore staged by a restoreSpace call at the same time applied instead; calling again is safe.
 */
export declare function eraseSpace<T extends SpaceObject>(namespace: DurableObjectNamespace<T>, name: string): Promise<void>;
export {};
//# sourceMappingURL=durable-object.d.ts.map