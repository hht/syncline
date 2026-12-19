import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Events, isolated, quiet } from '../cloud/events.ts';
import { pullBytes } from '../cloud/limits.ts';
import type { SpaceChecksum } from '../cloud/pulls.ts';
import { closeSocket, type Quota, Server, serverLimits } from '../cloud/server.ts';
import { Space } from '../cloud/space.ts';
import type { ServerWrite } from '../cloud/transaction.ts';
import { framed, framesType } from '../protocol/frames.ts';
import { type Change, ping, pong, subprotocol, unsupportedMessage } from '../protocol/messages.ts';
import { type PullRequest, parsePullBody, parsePullRequest } from '../protocol/pull-url.ts';
import { type CloudStorage, queryOf } from '../sqlite/storage.ts';
import { cloudTables } from '../tables/cloud-tables.ts';
import { schemaConflict, tablesOf } from '../tables/declaration.ts';
import { defineTables, type Schema, tableName } from '../tables/table-definitions.ts';
import type { Validation } from '../tables/validation.ts';
import { expiresHeader, numberHeader, spaceHeader, versionRejected } from './forward.ts';
import { isSocket, schemaFingerprintOf } from './requests.ts';
import { type Chore, reserved } from './schedule.ts';
import { ScheduledObject } from './scheduled-object.ts';
import { Upkeep } from './upkeep.ts';

/**
 * `first`, then each answer `rest` produces, each given only once `storage` has confirmed the writes before it: a runtime holds a
 * response until the writes before it are confirmed, but not the bytes a stream produces after it, so each later answer, read when
 * asked for, waits for the writes it may have read. Returning returns `rest`, whether or not an answer was asked for yet.
 * @see https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/http.c++#L1527-L1534
 * @see https://github.com/cloudflare/workerd/blob/d7fcb3b07fe1546eca665bb1cae04f2c65a49b2e/src/workerd/api/actor-state.c++#L788-L802
 */
export function confirmed(first: string, rest: Iterator<string>, storage: Pick<DurableObjectStorage, 'sync'>) {
  let given = false;
  return {
    async next() {
      if (!given) {
        given = true;
        return { value: first, done: false as const };
      }
      const produced = rest.next();
      if (!produced.done) await storage.sync();
      return produced;
    },
    async return() {
      rest.return?.();
      return { value: undefined, done: true as const };
    },
  };
}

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

/** Reads request body up to limit bytes, returning undefined if limit is exceeded. */
async function textWithin(request: Request, limit: number) {
  if (!request.body) return '';
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for await (const chunk of request.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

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
export class SpaceObject<Env = unknown> extends ScheduledObject<Env> {
  readonly #server: Server<WebSocket>;
  readonly #space: Space;
  readonly #chores: ReturnType<Features['chores']>;
  readonly #events: Events;
  readonly #upkeep: Upkeep;
  /** Whether a write is running: truncate would delete or empty the segments of keys it has recorded before it reads them back. */
  #writing = false;

  constructor(ctx: DurableObjectState, env: Env, schema: Schema, options: SpaceOptions, { checksum, chores }: Features) {
    super(ctx, env);
    const { cloud = {}, retired, readOnly, validation, onEvent: events = quiet, writeQuota, dailyWrites, connections } = options;
    this.#events = isolated(events);
    // Runtime sql.exec().raw() supports toArray() via iterator helpers.
    const storage = ctx.storage as unknown as CloudStorage;
    const tables = tablesOf(schema, 'schema');
    const cloudDeclared = tablesOf(cloud, 'cloud');
    // Options of the server and of the chores are checked before storage is touched: a start refused after the space commits its
    // schema change would leave the next start blind to it, keeping connections that must pull the new scope.
    const limits = serverLimits({ quota: writeQuota, dailyWrites, connections });
    this.#chores = chores({
      poll: (position, limit) => this.#space.poll(position, limit),
      by: (name, at) => this.timetable.by(name, at),
      reserved,
      events: this.#events,
    });
    const indexes = defineTables(storage, cloudTables(tables, cloudDeclared), tables);
    this.#space = new Space(storage, tables, { validation, events, retired, readOnly, checksum });
    this.#server = new Server(ctx, this.#space, undefined, events, limits);
    const query = queryOf(storage);
    const keep = cloudDeclared.map(tableName);
    this.#upkeep = new Upkeep(query, indexes, keep, this.timetable, this.#events, { truncation: this.#space });
    this.#chores.started(this.#space.head().version === 0, ctx.storage.kv);
    // Notifies chores when schema evolution commits on startup.
    if (this.#space.evolvedFrom) this.#chores.written();
    // Re-arms the alarm to recover scheduled times if the actor restarted before arming.
    void ctx.blockConcurrencyWhile(() => this.timetable.arm());
    // Automatically handles WebSocket ping/pong at the runtime layer without waking the actor.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
  }

  /** Handles incoming requests: upgrades WebSockets and serves POST pull requests. */
  override async fetch(request: Request) {
    const fingerprint = schemaFingerprintOf(request);
    // Forwarded requests must carry both expiration and space headers.
    const expires = numberHeader(request, expiresHeader);
    const space = request.headers.get(spaceHeader);
    if (expires === undefined || space === null) throw new Error('Request was not forwarded through forward');
    const rejected = versionRejected(request);
    if (rejected) return rejected;
    if (isSocket(request)) {
      const { 0: client, 1: server } = new WebSocketPair();
      this.#server.accept(server, parsePullRequest(new URL(request.url)).cookie, expires, fingerprint, space);
      return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': subprotocol } });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const schema = this.#server.schemaConflict(fingerprint);
    if (schema) return new Response(schema, { status: schemaConflict, headers: { 'Content-Type': 'application/json' } });
    const body = await textWithin(request, pullBytes);
    if (body === undefined) return new Response(null, { status: 413 });
    let pull: PullRequest;
    try {
      pull = parsePullBody(body);
    } catch {
      return new Response(null, { status: 400 });
    }
    // The first answer is read before answering, so a pull that cannot be read fails with its status rather than as a cut stream
    const answers = this.#server.pulls(pull, expires, space);
    const first = answers.next();
    if (first.done) throw new Error('a pull stream holds at least one answer');
    return new Response(framed(confirmed(first.value, answers, this.ctx.storage)), { headers: { 'Content-Type': framesType } });
  }

  /**
   * Receives WebSocket text messages. Does not implement `webSocketClose`: client Close frames are auto-replied by the runtime,
   * requiring the integrator's compatibility date to enable `web_socket_auto_reply_to_close`.
   * @see https://developers.cloudflare.com/workers/configuration/compatibility-flags/
   */
  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== 'string') return closeSocket(this.#events, socket, unsupportedMessage, 'text only');
    this.#afterWrite(() => this.#server.receive(socket, message));
  }

  /**
   * Executes a server write (imports, payment webhooks, etc., bypassing devices): called from integrator methods, runs synchronously,
   * and broadcasts notifications to all connected devices; rolls back and rethrows on error.
   * Bound each write (e.g. batch imports to a few thousand rows): platform storage operations have a timeout that resets the actor
   * and returns an error to the caller even if the write already committed, so retries must be idempotent (`tx.insert` only inserts missing rows).
   * Cannot be called over RPC because functions become async stubs across RPC boundaries while `write` must run synchronously.
   * A `write` returning a Promise (an async function) throws and rolls back, as does any `tx` call after `write` returns.
   * @see https://developers.cloudflare.com/durable-objects/observability/troubleshooting/ (storage operation exceeded timeout)
   */
  protected readonly mutate = <R>(write: ServerWrite<R>) => this.#afterWrite(() => this.#server.mutate(write));

  /**
   * Truncates the space's history of changes now: down to about 3/4 of the cap, as upkeep does once the history passes it, even below
   * the cap; or with `toLatest` up to the latest write, such as after a bulk import's last write. It runs in one go, committed with the
   * writes made before it with no `await` in between, so a reset, such as past the CPU limit, keeps none of them. Devices whose last sync
   * is older than the history kept, and full downloads and exports that started before it, then start over in full, keeping pending
   * writes. Bills about one row written per commit deleted. Throws a TypeError for options other than `{ toLatest?: boolean }` as a plain
   * object, and an Error inside a write, such as within `mutate`'s callback.
   * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ (writes with no intervening await commit atomically)
   */
  protected readonly truncate = (options?: { toLatest?: boolean }) => {
    const toLatest = toLatestOf(options);
    if (this.#writing) throw new Error('truncate cannot run inside a write, such as within mutate: call it after the write returns');
    while (this.#space.truncate(toLatest));
  };

  /** Returns held writes (awaiting repair): unexecutable client pushes with their raw changes, reason, commit version, and timestamp; returns at most `limit` items after version `after`. */
  protected readonly held = (batch?: { limit?: number; after?: number }) => this.#space.held(batch);

  /** Resubmits a held write after fixing data or code; defaults to the original changes if `changes` is omitted. Clears the held entry and notifies online devices on success, or throws if still unexecutable or no longer held. */
  protected readonly resubmit = (client: string, id: number, changes?: Change[]) =>
    this.#afterWrite(() => this.#server.resubmit(client, id, changes));

  /**
   * Executes due background upkeep chores, pluggable tasks, and integrator callbacks when an alarm fires.
   * @see https://developers.cloudflare.com/durable-objects/api/alarms/
   */
  override async alarm(info?: AlarmInvocationInfo) {
    const started = Date.now();
    await this.timetable.run(
      (name) => this.#upkeep.chore(name) ?? this.#chores.chore(name, started),
      (name) => this.scheduled(name),
      info?.scheduledTime,
    );
  }

  /**
   * Point-in-time recovery: stages a restore to a bookmark within the last 30 days and aborts the object in the same call, so the
   * restart applies it and closes every connection, which keeps in-flight mutations out of the restored history. Staging and the abort
   * share one call: a restore staged by a call that never restarted the object would apply at whatever restarts it next, discarding the
   * writes accepted meanwhile, and Cloudflare refuses to stage another over it ("already been scheduled"). A refused restore restarts the
   * object anyway, applying the staged one, with another reason, so restoreSpace rejects and the next call restores to `at`.
   * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ for PITR API
   * @see https://developers.cloudflare.com/durable-objects/api/state/ for abort
   */
  async restore(at: number) {
    const bookmark = await this.ctx.storage.getBookmarkForTime(at);
    try {
      await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    } catch (error) {
      // abort never returns.
      // @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/io/actor-cache.h#L298
      if (error instanceof Error && error.message.includes('already been scheduled')) this.ctx.abort(stagedInstead);
      throw error;
    }
    this.ctx.abort(restored(at));
  }

  /**
   * Deletes all of the object's storage (rows, history, write IDs, background tasks, and the subclass's own tables and key-value data),
   * then aborts the actor: the running space and its connections still refer to the deleted tables, so the restart rebuilds an empty
   * space. On Cloudflare, aborting before the deletion is flushed discards it and leaves every row in place, while the local runtime
   * keeps it either way. A restore staged and not yet applied, such as by a restoreSpace call running at the same time, applies at the
   * restart and brings the rows back: the abort then gives a different reason, which eraseSpace rejects with.
   * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ for deleteAll, sync, and bookmarks
   * @see https://developers.cloudflare.com/durable-objects/api/state/ for abort
   */
  async erase() {
    try {
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.sync();
    } catch (error) {
      // Tables may be gone, or go at the next flush, under a space still running on them: restart it either way.
      this.ctx.abort(`Space erase not confirmed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // Staging the erased state restores to what is already there, unless a restore is staged: the platform refuses a second one.
      await this.ctx.storage.onNextSessionRestoreBookmark(await this.ctx.storage.getCurrentBookmark());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A storage back-end without point-in-time recovery, such as the local runtime's, holds no staged restore. Otherwise the restart
      // still runs, never leaving the space on dropped tables, but with another reason, so eraseSpace rejects and the next call erases:
      // Cloudflare refuses a second staged restore with "already been scheduled", and that staged restore applies at this restart.
      // abort never returns.
      // @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/io/actor-cache.h#L298
      if (!message.includes('does not implement point-in-time recovery'))
        this.ctx.abort(message.includes('already been scheduled') ? restoredInstead : `Space erase not confirmed: ${message}`);
    }
    this.ctx.abort(erased);
  }

  /** Wraps potentially mutating operations and notifies background chores when the head version advances. */
  #afterWrite<T>(write: () => T): T {
    const before = this.#space.head().version;
    const writing = this.#writing;
    this.#writing = true;
    try {
      return write();
    } finally {
      this.#writing = writing;
      if (this.#space.head().version !== before) {
        this.#chores.written();
        this.#upkeep.written();
        // Held, as scheduling holds it, so an idle space still wakes for its exports
        this.ctx.waitUntil(this.timetable.arm());
      }
    }
  }
}

/**
 * Reads truncate's options, refusing all but no options or `{ toLatest?: boolean }` as a plain object with no other own property: an
 * unknown, misspelled, inherited, or accessor property would otherwise truncate less than asked. The error shows no value, which may not
 * convert to text.
 */
function toLatestOf(options: unknown) {
  if (options === undefined) return false;
  const plain = typeof options === 'object' && options !== null && [Object.prototype, null].includes(Object.getPrototypeOf(options));
  const property = plain ? Object.getOwnPropertyDescriptor(options, 'toLatest') : undefined;
  const toLatest = property?.value === undefined ? false : property.value;
  if (
    !plain ||
    Reflect.ownKeys(options).some((key) => key !== 'toLatest') ||
    (property && !('value' in property)) ||
    typeof toLatest !== 'boolean'
  )
    throw new TypeError('truncate takes no options or { toLatest?: boolean } as a plain object');
  return toLatest;
}

/** Throws unless name is a non-empty string: getByName reaches any such name, as the integrator's own calls to the space do. */
function checkName(name: unknown, call: string) {
  if (!(typeof name === 'string' && name !== '')) throw new TypeError(`${call} needs a space name, a non-empty string: ${String(name)}`);
}

/**
 * Restores a private space to a point in time within the last 30 days:
 * stages the bookmark and restarts the Durable Object actor in one call.
 * Disconnected devices reconnect, full-pull (refetch), and push preserved pending writes across the version jump.
 * Rejects when the restore may not have applied, such as when the call may not have reached the object, or a restore staged by an
 * earlier call, or by a concurrent call to another time, applied instead; calling again restores to `at`.
 */
export async function restoreSpace<T extends SpaceObject>(namespace: DurableObjectNamespace<T>, name: string, at: number) {
  checkName(name, 'restoreSpace');
  if (!(typeof at === 'number' && Number.isFinite(at) && at > 0))
    throw new Error(`restoreSpace got at ${String(at)}: at must be a positive finite number of epoch milliseconds`);
  // Only the restore's own reset: another one, such as a deploy, may have come before the restore was staged.
  await untilReset(namespace.getByName(name).restore(at), restored(at));
}

/**
 * Erases a private space: deletes everything it stores in the cloud and restarts its Durable Object, closing every connection.
 * Devices that reconnect download everything again, now empty. Writes still pending on a device upload again while its token is
 * accepted, so refuse the user's tokens first. Exporter destinations keep their rows until the space is written again.
 * {@link restoreSpace} can bring the space back for 30 days. Rejects when the space may not be erased, such as when the call may not
 * have reached the object or a restore staged by a restoreSpace call at the same time applied instead; calling again is safe.
 */
export async function eraseSpace<T extends SpaceObject>(namespace: DurableObjectNamespace<T>, name: string) {
  checkName(name, 'eraseSpace');
  // Only the erase's own reset: another one, such as a deploy, may have discarded the deletion before it was flushed.
  await untilReset(namespace.getByName(name).erase(), erased);
}

/** Abort reasons of {@link SpaceObject.erase} and {@link SpaceObject.restore}, which the reset error carries as its message. */
const erased = 'Space erased';
// A restore's reason names its time: a call whose own restore never staged rejects on another call's reset, unless both asked one time.
const restored = (at: number) => `Point-in-time recovery to ${at}`;
const stagedInstead = 'Space not restored to the time asked: a restore staged earlier applied instead. Call restoreSpace again.';
const restoredInstead = 'Space not erased: a restore staged by restoreSpace applied instead. Call eraseSpace again.';

/**
 * Awaits a call that ends by resetting the object with `reason`: that reset rejects it, so only other rejections reach the caller,
 * including resets with another reason.
 * @see https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
 */
const untilReset = (call: Promise<void>, reason: string) =>
  call.catch((error: unknown) => {
    const reset = error instanceof Error && (error as { durableObjectReset?: boolean }).durableObjectReset === true;
    if (!reset || error.message !== reason) throw error;
  });
