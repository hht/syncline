import { DurableObject } from 'cloudflare:workers';
import { Broadcast } from '../cloud/broadcast.ts';
import { Buckets } from '../cloud/buckets.ts';
import { type Events, isolated, quiet } from '../cloud/events.ts';
import { type Confirmed, Fanout } from '../cloud/fanout.ts';
import { nameBytes, notifyTimeout } from '../cloud/limits.ts';
import type { Round } from '../cloud/shared.ts';
import { Space } from '../cloud/space.ts';
import { withTimeout } from '../cloud/timeout.ts';
import type { ServerWrite } from '../cloud/transaction.ts';
import { frame, framesType } from '../protocol/frames.ts';
import { type Chunk, type Poke, ping, pong, type Reset, socketLimit, subprotocol } from '../protocol/messages.ts';
import { type PullRequest, parsePullRequest } from '../protocol/pull-url.ts';
import { utf8Bytes } from '../protocol/size.ts';
import { tryIndex } from '../sqlite/sql.ts';
import { type CloudStorage, queryOf } from '../sqlite/storage.ts';
import { cloudTables } from '../tables/cloud-tables.ts';
import { retiredOf, tablesOf } from '../tables/declaration.ts';
import { defineTables, type Schema, tableName } from '../tables/table-definitions.ts';
import type { Validation } from '../tables/validation.ts';
import { expiresHeader, numberHeader, versionRejected } from './forward.ts';
import { ignoreNativeReferences } from './native-references.ts';
import { isSocket } from './requests.ts';
import { reserved } from './schedule.ts';
import { ScheduledObject } from './scheduled-object.ts';
import { nextHeader, type SharedDefinition, shardCount, shardName, subscribedOf } from './shared-forward.ts';
import { Upkeep } from './upkeep.ts';

export { forwardShared, type SharedDefinition, type SharedIdentity, SynclineSharedEntry } from './shared-forward.ts';

/**
 * Shared spaces on Cloudflare Workers (backed by Workers Cache):
 * - Entry router ({@link forwardShared}) verifies identity and resolves token subscriptions: routes WebSockets to random broadcast shards;
 *   strips `Authorization` on HTTP pulls, puts the subscription in `ctx.props`, and calls the cache-enabled entrypoint ({@link SynclineSharedEntry})
 *   via `ctx.exports` so identical subscriptions and URLs share one cached response across the network;
 * - The entrypoint calls the shared space Durable Object ({@link SynclineSharedSpace}, since DO responses themselves are not cached), which sets cache TTLs by chunk type;
 * - Server writes (`mutate`) dispatch the resulting round (changed rows and their buckets) in parallel to all broadcast shards ({@link SynclineBroadcast}),
 *   which filter by each connection's subscription; see {@link Fanout} for per-shard delivery, timeouts, persistence, and backoff retries.
 * Integrators subclass these three classes, pass the shared definition (tables and bucket rules), disable caching on the entry Worker, and enable caching on the {@link SynclineSharedEntry} subclass.
 * What it should not know: how identities are verified, how subscriptions are derived from identities, or integrator business logic.
 * @see https://developers.cloudflare.com/workers/cache/examples/
 * @see https://github.com/electric-sql/electric/blob/3f9809fb0bd894cb74470d434749673492ad7acf/packages/sync-service/lib/electric/shapes/api/response.ex
 */

// Monotonically increasing version acknowledged by all broadcast shards, with those shards, stored in shared space KV.
const fanoutKey = 'syncline:fanout';
// Registered chore name for fanout dispatch and periodic wakeups in the schedule table.
const deliverName = `${reserved}deliver`;

// Fanout retry backoff parameters.
const retryDelay = 1000;
const retry = { base: retryDelay, max: 60_000 };
// Periodic wakeup interval (24 alarms per day) to retry unacknowledged fanouts or push newly scanned versions across deploys.
const refreshInterval = 3_600_000;

/** Maximum character count of changed rows in a fanout round to keep individual shard notices within socketLimit. */
const roundLimit = 10 * socketLimit;

/**
 * Returns the Durable Object's name, from which broadcast shard names derive; throws when it was reached without one.
 * Reached through an ID from idFromString or newUniqueId, or by a name over nameBytes, an object has no name, so a space would fan out
 * to shards no device connects to.
 * @see https://developers.cloudflare.com/durable-objects/api/id/#name
 */
function nameOf(ctx: DurableObjectState) {
  const { name } = ctx.id;
  if (name === undefined)
    throw new Error(
      `A shared space Durable Object reached by an ID without a name (idFromString, newUniqueId) or by a name over ${nameBytes} bytes cannot route its shards: reach it by name (getByName, idFromName)`,
    );
  return name;
}

/** Computes Cache-Control header based on pull request and chunk properties. */
function cacheControl(request: PullRequest, chunk: Poke | Chunk | Reset) {
  // Requests with floor versions cannot be served before the cloud reaches that version (model/Shared.tla): bypass cache if not reached.
  // Shared chunks always carry seen (the type shares the optional field with private spaces), so the 0 never applies.
  if (request.atLeast !== undefined && !('reset' in chunk) && (chunk.seen ?? 0) < request.atLeast) return 'no-store';
  // Requests with incarnations bypass cache if the space incarnation has changed.
  if (request.incarnation !== undefined && chunk.incarnation !== request.incarnation) return 'no-store';
  if ('reset' in chunk || 'cookie' in chunk) return 'public, max-age=5';
  if (request.cursor === undefined) return 'public, max-age=60';
  return 'public, max-age=86400';
}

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
 * Returns the bucket rule indexes of a table, checking the rules' SQL first: called once the table exists, before its partial indexes
 * carry the filters into SQL. A filter SQLite refuses in an index would fail the build at every retry and every write after, so each
 * index not among `built` tries its filter first; a restart then writes nothing.
 */
const ruleIndexes = (storage: CloudStorage, buckets: Buckets) => (table: string, built: ReadonlySet<string>) => {
  buckets.check(queryOf(storage), table);
  const ruled = buckets.indexes(table);
  for (const { rule, name, columns, where } of ruled)
    if (where !== undefined && !built.has(name))
      try {
        tryIndex(storage, table, columns, where);
      } catch (error) {
        throw new Error(`Bucket rule "${rule}" filter on "${table}" fails in SQLite: ${String(error)}`, { cause: error });
      }
  return ruled;
};

/**
 * Shared space Durable Object: written only by the server (`mutate`), read-only for devices; entered only via {@link SynclineSharedEntry} for pulls and {@link SynclineBroadcast} for live notifications.
 * Integrators subclass it and pass the definition (tables and bucket rules, shared with the entry Worker); `mutate`, `schedule`, and `unschedule` are instance properties like on {@link SynclineSpace} and cannot be called over RPC.
 * Alarms are managed here: fanout delivery and integrator timers are registered in the schedule table; subclasses must not override `alarm`—register timers via `schedule` and handle them in `scheduled`.
 */
export class SynclineSharedSpace<Env = unknown> extends ScheduledObject<Env> {
  readonly #space: Space;
  readonly #events: Events;
  readonly #upkeep: Upkeep;
  readonly #fanout: Fanout;

  /** Initializes tables, bucket rules, indexes, upkeep chores, and fanout delivery from `options` (see {@link SharedOptions}). */
  constructor(ctx: DurableObjectState, env: Env, options: SharedOptions<Env>) {
    super(ctx, env);
    // Checked before touching storage
    const name = nameOf(ctx);
    const shards = Array.from({ length: shardCount(options) }, (_, index) => shardName(name, index));
    if (utf8Bytes(shardName(name, shards.length - 1)) > nameBytes)
      throw new Error(`Shared space name is too long: with its shard suffix (#${shards.length - 1}) it must fit in ${nameBytes} bytes`);
    const broadcast = typeof options.broadcast === 'function' ? options.broadcast(env) : undefined;
    // Used only once a write fans out, which would fail every write instead
    if (typeof broadcast?.getByName !== 'function')
      throw new TypeError('broadcast must be a function returning a Durable Object namespace');
    const { schema, rules, chunkRows, cloud = {}, validation, onEvent: events = quiet, retired } = options;
    this.#events = isolated(events);
    const tables = tablesOf(schema, 'schema');
    const cloudDeclared = tablesOf(cloud, 'cloud');
    const storage = ctx.storage as unknown as CloudStorage;
    const buckets = new Buckets(tables, rules);
    const query = queryOf(storage);
    ignoreNativeReferences(ctx, [...tables.map(tableName), ...retiredOf(retired ?? [])]);
    const indexes = defineTables(storage, cloudTables(tables, cloudDeclared), tables, ruleIndexes(storage, buckets));
    this.#space = new Space(storage, tables, { shared: { buckets: rules, chunkRows }, events, validation, retired });
    this.#upkeep = new Upkeep(query, indexes, cloudDeclared.map(tableName), this.timetable, this.#events, {
      counting: this.#space.bucketRows,
      truncation: this.#space,
    });
    // Dispatches fanout rounds with notifyTimeout per shard; updates KV when all shards acknowledge.
    this.#fanout = new Fanout(
      {
        shards,
        head: () => this.#space.head(),
        round: (from, head) => this.#space.round(roundLimit, from ?? head),
        send: (shard, round) =>
          withTimeout(broadcast.getByName(shard).notify(round), notifyTimeout, `Shard timed out after ${notifyTimeout / 1000}s`),
        failed: (shard, error) => this.#events({ type: 'notice.failed', shard, reason: String(error) }),
        confirmed: (state) => ctx.storage.kv.put(fanoutKey, state),
      },
      ctx.storage.kv.get<Confirmed>(fanoutKey) ?? null,
    );
    // Dispatches immediately if unacknowledged shards or pending rescans exist, else keeps the scheduled time. Replaces the entry outright on
    // every start, clearing the lease and reset count a reset left: rounds are bounded by shard timeouts, so delivery is never the task
    // whose reset restarted the object, and runs other resets cut must not pause it. Once acknowledged the entry exists (the start that
    // found shards behind wrote it, and every delivery run reschedules it), so the fallback time never applies.
    const when = this.#fanout.allAcked() ? (this.timetable.when(deliverName) ?? Date.now() + refreshInterval) : Date.now();
    this.timetable.at(deliverName, when);
    // Re-arms the alarm on startup to recover scheduled times if the actor restarted before setting the alarm.
    void ctx.blockConcurrencyWhile(() => this.timetable.arm());
  }

  /** Handles HTTP pull requests: query parameters in URL, subscription in forwarded request headers. */
  override async fetch(request: Request) {
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    const subscribed = subscribedOf(request);
    if (!subscribed) throw new Error('Pull request was not forwarded through the entry Worker');
    const rejected = versionRejected(request);
    if (rejected) return rejected;
    const pull = parsePullRequest(new URL(request.url));
    const chunk = this.#space.pullShared(pull, subscribed);
    // Only an intermediate chunk leads to a pull that follows: a final one's next resumes a device whose staged chunks it fell behind. A
    // cursor is JSON text, which escapes a lone surrogate, so encoding it never throws
    const next = 'next' in chunk && !('cookie' in chunk) ? { [nextHeader]: encodeURIComponent(chunk.next) } : {};
    return new Response(await frame(JSON.stringify(chunk)), {
      headers: { 'Content-Type': framesType, 'Cache-Control': cacheControl(pull, chunk), ...next },
    });
  }

  /** Returns the latest empty round for broadcast shards to catch up out-of-sync client cookies. */
  latest(): Round {
    return this.#space.round(roundLimit);
  }

  /**
   * Executes a server write: called from integrator methods, commits synchronously, and dispatches the round in parallel to all broadcast shards,
   * awaiting delivery of a round covering this commit; rolls back and rethrows on execution error.
   * `write` must run synchronously: one returning a Promise (an async function) throws and rolls back, as does any `tx` call after `write` returns.
   * Throwing does not guarantee the write was not committed (for example, if the actor is reset after committing while delivering notices), so retries must be idempotent.
   * Schedules a retry only when a shard did not take its round. A delivery cut by a reset of the object (deploy or timeout) resumes from the
   * persisted version when the object next starts, on any request or at the hourly wakeup at the latest: the commit and the persisted version
   * already record that it is owed, and arming an alarm before every delivery would bill each write 4 more rows.
   */
  protected readonly mutate = async <R>(write: ServerWrite<R>) => {
    // Clients connect to broadcast shards; fanout rounds are delivered separately, so mutate commits directly.
    const base = this.#space.head();
    this.#space.mutate(write, 0);
    // Omit fanout when no synced tables were modified.
    if (this.#space.head().version === base.version) return;
    // Schedules commit log truncation if limits were exceeded.
    this.#upkeep.written();
    if (!(await this.#fanout.deliver())) this.timetable.by(deliverName, Date.now() + retryDelay);
    await this.timetable.arm();
  };

  /** Executes due background upkeep chores, fanout redelivery, periodic wakeups, and integrator callbacks. */
  override async alarm(info?: AlarmInvocationInfo) {
    await this.timetable.run(
      (name) =>
        this.#upkeep.chore(name) ?? (name === deliverName ? { run: () => this.#redeliver(), retry, failed: () => undefined } : undefined),
      (name) => this.scheduled(name),
      info?.scheduledTime,
    );
  }

  /** Retries fanout delivery during alarms, rethrowing to trigger backoff if shards remain unacknowledged. */
  async #redeliver() {
    await this.#fanout.deliver();
    // Checks acknowledgments synchronously to prevent intervening mutations from overwriting delivery state.
    if (!this.#fanout.allAcked()) throw new Error('Some broadcast shards have not acknowledged fanout');
    // Reschedules periodic wakeup if all shards are caught up.
    this.timetable.at(deliverName, Date.now() + refreshInterval);
    return false;
  }
}

/** Broadcast shard Durable Object: bridges hibernatable WebSockets to {@link Broadcast} in memory. */
export class SynclineBroadcast<Env = unknown> extends DurableObject<Env> {
  readonly #broadcast: Broadcast<WebSocket>;
  /** Scheduled alarm epoch ms, null if no alarm is scheduled, undefined until read from storage. */
  #alarm: number | null | undefined;

  constructor(ctx: DurableObjectState, env: Env, shared: DurableObjectNamespace<SynclineSharedSpace>, onEvent?: Events) {
    super(ctx, env);
    // Used only once a device connects, which would fail every connection instead
    if (typeof shared?.getByName !== 'function') throw new TypeError('SynclineBroadcast needs the shared space namespace');
    // Resolved per query rather than at construction: Cloudflare documents the name for requests by name and for alarms, not for hibernated
    // WebSocket wakeups, so a wakeup without it must not fail construction
    const space = () => {
      const name = nameOf(ctx);
      return shared.getByName(name.slice(0, name.lastIndexOf('#')));
    };
    this.#broadcast = new Broadcast(ctx, async () => (await space().latest()) as Round, onEvent);
    // Configures automatic WebSocket ping-pong handling at the runtime layer without waking the actor.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
  }

  override async fetch(request: Request) {
    if (!isSocket(request)) return new Response(null, { status: 405 });
    const expiresAt = numberHeader(request, expiresHeader);
    const subscribed = subscribedOf(request);
    if (expiresAt === undefined || !subscribed) throw new Error('WebSocket connection was not forwarded through the entry Worker');
    const rejected = versionRejected(request);
    if (rejected) return rejected;
    const { 0: client, 1: server } = new WebSocketPair();
    await this.#broadcast.accept(server, parsePullRequest(new URL(request.url)).cookie, expiresAt, subscribed);
    // Accepted first, so an alarm firing meanwhile finds the connection; failing to store its alarm, it closes rather than outliving
    // its token unwatched
    try {
      await this.#wakeBy(expiresAt);
    } catch (error) {
      if (server.readyState === WebSocket.OPEN) server.close(1011, 'internal error');
      throw error;
    }
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': subprotocol } });
  }

  override webSocketMessage(socket: WebSocket) {
    this.#broadcast.receive(socket);
  }

  notify(round: Round) {
    return this.#broadcast.notify(round);
  }

  /** Closes expired connections and schedules alarms for upcoming expiries. */
  override async alarm() {
    this.#alarm = null;
    const earliest = this.#broadcast.closeExpired();
    if (earliest !== undefined) await this.#wakeBy(earliest);
  }

  /**
   * Batches alarm wakeups for expiring connections to the next whole minute after now, capped at 24 hours into the future. Never now or
   * before: Cloudflare sets a past time to now, and the run for a time that sets that same time is never followed by another, leaving the
   * alarm stored but never run.
   * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
   * @see https://github.com/cloudflare/workerd/issues/7915
   */
  async #wakeBy(at: number) {
    const minute = Math.ceil(Math.min(Math.max(at, Date.now() + 1), Date.now() + 86_400_000) / 60_000) * 60_000;
    if (this.#alarm === undefined) {
      const stored = await this.ctx.storage.getAlarm();
      // Connections accepted at once all read here: only the first to return records the stored alarm, the others keep what was set since.
      if (this.#alarm === undefined) this.#alarm = stored;
    }
    if (this.#alarm !== null && this.#alarm <= minute) return;
    this.#alarm = minute;
    try {
      await this.ctx.storage.setAlarm(minute);
    } catch (error) {
      // Not stored: the next connection reads the stored alarm again, unless an earlier one has been set since
      if (this.#alarm === minute) this.#alarm = undefined;
      throw error;
    }
  }
}
