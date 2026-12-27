import { drizzle } from 'drizzle-orm/durable-sqlite';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { writeRows } from '../protocol/limits.ts';
import { type Change, type Chunk, type Cookie, chunkLimit, type Poke, type Reset } from '../protocol/messages.ts';
import { type Pushed, parseChanges } from '../protocol/parse.ts';
import type { PullRequest } from '../protocol/pull-url.ts';
import { type CloudStorage, type Query, scanOf } from '../sqlite/storage.ts';
import { type Declaration, readOnlyIn, readOnlyOf, retiredOf, tableList } from '../tables/declaration.ts';
import { prepareInternalTables } from '../tables/internal-tables.ts';
import { Rows } from '../tables/rows.ts';
import { type Validation, Validator } from '../tables/validation.ts';
import { BucketRows } from './bucket-rows.ts';
import { Buckets } from './buckets.ts';
import { type CommitContext, commitWrite } from './commit-write.ts';
import { Commits, type Keys } from './commits.ts';
import { DailyWrites } from './daily-writes.ts';
import { type Events, isolated, quiet } from './events.ts';
import { evolveOnOpen, reviseRules } from './evolution.ts';
import { HeldWrites, heldIn } from './held.ts';
import { readRows } from './limits.ts';
import { pull, type SpaceChecksum } from './pulls.ts';
import { PushedWrites } from './pushed-writes.ts';
import { Reader } from './reader.ts';
import { writeOnServer } from './server-write.ts';
import { bucketsBefore, defaultRows, pullShared, type Round, type Shared, type Subscribed, sharedRound } from './shared.ts';
import type { Transaction } from './transaction.ts';
import { WrittenRows } from './written-rows.ts';

/**
 * Executes commits and streams changes for a cloud sync space under a single monotonically increasing version.
 * Shared spaces (shared) are written exclusively by server writes and streamed according to subscribed buckets.
 * Every write records a commit log row noting touched rows; changes after a given version are queried from the log.
 * Client mutation progress (lmid) is maintained in the client table.
 * Both device writes and server writes (such as data imports) commit through this log and stream incrementally to devices.
 * Pull pagination state is stored entirely within the client's cursor without server-side session state:
 * pulls scan modified tables first, then walk the commit tail up to head. Rows reflect current values;
 * rows modified after the pull began are re-emitted in the tail, so staging intermediate chunks until the final chunk lands
 * reconstructs an exact snapshot matching the cloud head.
 * Pushed device writes apply row-level changes; server writes execute via Transaction.
 * Sync scope is governed by the declared schema: only declared tables and columns are streamed; cloud tables may contain extra
 * cloud-only columns, which pushed writes never touch and server writes set through cloud table definitions; a server write touching a
 * synced row records it whichever columns changed, since bucket filters may read cloud-only columns. Undeclared cloud-only tables commit
 * without sync tracking.
 * What it should not know: transport protocols, auth credentials, or application business logic.
 * @see https://doc.replicache.dev/strategies/per-space-version
 * @see https://zero.rocicorp.dev/llms.txt
 */

/** Opaque notice when live patch exceeds socket limit (UTF-8 bytes): carries version and confirmations without patch; client pulls over HTTP. */
export type Oversized = Omit<Poke, 'patch'>;

/**
 * validation: Standard Schema for validating modified rows; throws if un-syncable columns (BLOB, bigint) are declared.
 * shared: configuration for shared spaces (server-written, client-read-only, bucket subscription filtering, edge-cached pulls).
 * retired: retired table and column names (table.column) permanently excluded from sync.
 * readOnly: synced tables writable only on the server; pushed client mutations modifying them are held.
 * commitFloor: minimum commit log cap in bytes (Commits, reduced in tests).
 * checksum: computes row checksums for pull verification.
 * pushRows: maximum billed row writes per push batch (defaults to writeRows, reduced in tests).
 */
type SpaceOptions = {
  validation?: Validation | undefined;
  shared?: Shared;
  events?: Events;
  retired?: string[] | undefined;
  readOnly?: SQLiteTable[] | undefined;
  commitFloor?: number;
  checksum?: SpaceChecksum | undefined;
  pushRows?: number | undefined;
};

export class Space {
  readonly #storage: CloudStorage;
  readonly #rows: Rows;
  readonly #log: Commits;
  readonly #db;
  readonly #reader: Reader;
  readonly #held: HeldWrites;
  readonly #events: Events;
  readonly #checksum: SpaceChecksum | undefined;
  readonly #pushRows: number;
  readonly #daily = new DailyWrites(() => this.#log.used());
  readonly #query: Query = (sql, ...bindings) => this.#daily.count(this.#storage.sql.exec(sql, ...bindings));
  /** Shared space bucket rules and per-bucket row tallies (BucketRows, maintained by upkeep chores); undefined for private spaces. */
  readonly #buckets: Buckets | undefined;
  readonly bucketRows: BucketRows | undefined;
  /** Commit execution context for commitWrite. */
  readonly #context: CommitContext;
  /** Declared schema and retired names: evaluates client compatibility and strips retired entries from pushed writes. */
  readonly declaration: Declaration;
  readonly retired: ReadonlySet<string>;
  /** Names of tables writable only on the server. */
  readonly #readOnly: ReadonlySet<string>;
  /** Prior head cookie before scope changes on open (entered tables, bucket rule revisions); undefined if unchanged. */
  readonly evolvedFrom: Cookie | undefined;
  readonly #writes: PushedWrites;

  constructor(storage: CloudStorage, tables: SQLiteTable[], options: SpaceOptions = {}) {
    const { validation, shared, events = quiet, commitFloor, checksum, pushRows = writeRows } = options;
    const { retired = [], readOnly = [] } = options;
    this.#readOnly = readOnlyOf(tables, tableList(readOnly, 'readOnly'));
    const retiring = retiredOf(retired);
    const chunkRows = shared && (shared.chunkRows === undefined ? defaultRows : shared.chunkRows);
    if (chunkRows !== undefined && !(Number.isInteger(chunkRows) && chunkRows > 0))
      throw new TypeError(`chunkRows must be a positive integer, got ${String(chunkRows)}`);
    this.#events = isolated(events);
    this.#checksum = checksum;
    this.#pushRows = pushRows;
    this.#storage = storage;
    this.#rows = new Rows(tables);
    const validator = new Validator(tables, validation);
    // Casts storage to DurableObjectStorage parameters expected by Drizzle.
    this.#db = drizzle(storage as unknown as Parameters<typeof drizzle>[0]);
    prepareInternalTables(storage);
    const query = this.#query;
    const scan = scanOf(storage);
    this.#log = new Commits(query, scan, { chunkRows, commitFloor });
    this.#held = new HeldWrites(query, scan);
    this.#reader = new Reader(query, scan, tables, this.#log);
    const buckets = shared && new Buckets(tables, shared.buckets);
    buckets?.check(query);
    this.#buckets = buckets;
    const opened = this.#log.head();
    // Entering tables rescan from next commit version; revised bucket rules also rescan.
    const record = (keys: Keys) => this.#log.record(keys);
    const evolved = evolveOnOpen(storage, query, tables, retiring, opened.version === 0, record, this.#events);
    const counts = buckets && new BucketRows(storage, query, buckets, this.#reader.tables.order());
    this.bucketRows = counts;
    this.#context = { storage, commits: this.#log, query, rows: this.#rows, validator, buckets, bucketRows: counts };
    if (buckets) storage.transactionSync(() => counts?.restart(reviseRules(query, tables, buckets, record, new Set(evolved.entered))));
    this.declaration = evolved.declaration;
    this.retired = evolved.retired;
    this.evolvedFrom = this.#log.head().version === opened.version ? undefined : opened;
    this.#writes = new PushedWrites({
      context: this.#context,
      daily: this.#daily,
      held: this.#held,
      events: this.#events,
      declaration: this.declaration,
      retired: this.retired,
      readOnly: this.#readOnly,
    });
  }

  /**
   * Executes a batch of pushed client mutations sequentially.
   *
   * Skips already-processed mutation IDs; executes mutation IDs matching lmid + 1.
   * Consecutive put and patch writes of one client with contiguous IDs commit as one write (a run, see PushedWrites.execute).
   * If mutation ID is greater than lmid + 1 and marked first (earliest pending write on that client after PITR rolled back confirmed writes),
   * advances lmid across the gap and executes within the same transaction (Process in TLA+ models).
   * Permanent client mutation identity (client, id) is preserved without renumbering.
   * Other gaps (missing prior writes without first) are skipped and emit write.skipped.
   * Non-executable writes and malformed mutations are held and advance lmid.
   * Transient storage errors (isTransient) throw without advancing lmid for the failing write, preserving earlier committed writes.
   * Workload accumulates billed row writes up to pushRows, stopping after the cap-reaching write or run while the client pushes remainder (HandlePush in TLA+ models);
   * a run changes at most the rows left.
   * Returns poke notice for online devices confirming executed writes, or Oversized if JSON payload exceeds limit.
   * @see https://doc.replicache.dev/reference/server-push
   * @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/util/sqlite.c%2B%2B
   * @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/io/actor-sqlite.c%2B%2B
   * @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/io/io-context.c%2B%2B
   */
  push(mutations: Pushed[]): Poke | undefined;
  push(mutations: Pushed[], limit: number): Poke | Oversized | undefined;
  push(mutations: Pushed[], limit = Number.POSITIVE_INFINITY): Poke | Oversized | undefined {
    const base = this.#log.head();
    let head = base;
    const written = new WrittenRows(limit);
    // Tracks processed mutation IDs per client within batch; executed records writes processed in this push.
    const known = new Map<string, number>();
    const executed = new Map<string, number>();
    const start = this.#daily.written;
    for (let at = 0; at < mutations.length; at += 1) {
      const mutation = mutations[at] as Pushed;
      const { client, id, first } = mutation;
      const lmid = known.get(client) ?? this.#log.lmid(client);
      known.set(client, lmid);
      if (id <= lmid) continue;
      if (id > lmid + 1 && !first) {
        this.#events({ type: 'write.skipped', client, id, lmid });
        continue;
      }
      const step = this.#writes.execute(mutations, at, this.#pushRows - (this.#daily.written - start), written);
      head = step.head;
      at += step.decided - 1;
      known.set(client, id + step.decided - 1);
      executed.set(client, id + step.decided - 1);
      if (this.#daily.written - start >= this.#pushRows) break;
    }
    if (executed.size === 0) return undefined;
    // Confirms mutation IDs processed across clients in this batch.
    return this.#notify(base, head, { lmids: Object.fromEntries(executed), ...heldIn(this.#held.since(base.version)) }, written);
  }

  /** The pushed writes not executed or held yet: a device sends one again until it hears of its confirmation. */
  unexecuted(mutations: Pushed[]) {
    const lmids = new Map([...new Set(mutations.map(({ client }) => client))].map((client) => [client, this.#log.lmid(client)]));
    return mutations.filter(({ client, id }) => id > (lmids.get(client) as number));
  }

  /**
   * Executes a server write transaction (imports, webhooks, etc., without client origin) and broadcasts notifications.
   * Cascades deletions along foreign keys; throws Reject if foreign keys remain unsatisfied after execution.
   * Rolls back completely on error without recording a commit.
   * Omits poke construction (Oversized) when JSON payload exceeds limit or when limit is 0 (no online devices).
   */
  mutate(write: (tx: Transaction) => void): Poke;
  mutate(write: (tx: Transaction) => void, limit: number): Poke | Oversized;
  mutate(write: (tx: Transaction) => void, limit = Number.POSITIVE_INFINITY): Poke | Oversized {
    const base = this.#log.head();
    const before = this.#buckets && bucketsBefore(this.#buckets, this.#query);
    const context = { db: this.#db, query: this.#query, rows: this.#rows, bucketsBefore: before };
    const written = new WrittenRows(limit);
    const head = written.record((touched) =>
      commitWrite(this.#context, null, null, (changed) => writeOnServer(context, write, changed), { parents: true, touched }),
    );
    return this.#notify(base, head, { lmids: {} }, written);
  }

  /** Fetches a pull chunk for an HTTP pull. */
  pull(request: PullRequest, limit: number): Poke | Chunk {
    const { chunk, chars } = this.#pull(request, limit, false);
    return this.#pulled('private', chunk, chars);
  }

  /**
   * Builds the catch-up of a connection whose cookie is on history, returning the message `encode` makes of it, or undefined when the
   * catch-up takes more than one chunk or `encode` refuses it, as past the size of a message: the device then gets a hint, and pulls.
   * Only a catch-up returned counts as a pulled chunk.
   */
  catchUp<T>(cookie: Cookie, limit: number, encode: (poke: Poke) => T | undefined): T | undefined {
    // A chunk reading Commits.after counts at least 1 row per commit, so from readRows commits it stops short of the head: skips reading it.
    if (this.#log.head().version - cookie.version >= readRows) return undefined;
    const { chunk, chars } = this.#pull({ cookie }, limit, true);
    const message = 'next' in chunk ? undefined : encode(chunk);
    if (message !== undefined) this.#pulled('private', chunk, chars);
    return message;
  }

  #pull(request: PullRequest, limit: number, catchUp: boolean) {
    const checksum = this.#checksum;
    const report = {
      databaseSize: () => this.#storage.sql.databaseSize,
      held: this.#held,
      ...(checksum && { checksum: (cursor: string, rows: number | undefined) => checksum(this.#reader.tables, cursor, rows) }),
    };
    return pull(this.#log, this.#reader, request, limit, report, catchUp);
  }

  /** Polls a chunk for an external consumer/exporter without emitting client pull events. */
  poll(position: string | undefined, limit: number) {
    return this.#reader.poll(position, limit);
  }

  /**
   * Fetches a pull chunk for a shared space according to authorized bucket subscriptions.
   * Responses include subscription hash and space incarnation.
   */
  pullShared(request: PullRequest, subscribed: Subscribed, limit = chunkLimit): Poke | Chunk | Reset {
    const counts = { buckets: this.#shared(), rows: this.bucketRows as BucketRows };
    return pullShared(this.#log, this.#reader, request, { ...counts, ...subscribed }, limit, {
      reset: (cookie) => this.#events({ type: 'cookie.reset', version: cookie?.version ?? 0 }),
      pulled: (pulled, chars) => this.#pulled('shared', pulled, chars),
    });
  }

  /** Lists held writes in chronological order; see HeldWrites.list for pagination. */
  held(batch?: { limit?: number; after?: number }) {
    return this.#held.list(batch);
  }

  /**
   * Resubmits a held write as a server commit after repairing data or code.
   * Executes changes as row mutations without client ID; on success, clears the held record and broadcasts notifications.
   * Defaults to stored raw changes; throws and remains held if execution fails.
   */
  resubmit(client: string, id: number, changes?: Change[]): Poke;
  resubmit(client: string, id: number, changes: Change[] | undefined, limit: number): Poke | Oversized;
  resubmit(client: string, id: number, changes?: Change[], limit = Number.POSITIVE_INFINITY): Poke | Oversized {
    // Re-executes only currently held writes: re-executing unheld or previously resubmitted writes would overwrite newer changes.
    if (!this.#held.has(client, id))
      throw new Error(`Held write not found for client ${client} at mutation ID ${id}; provide an existing held mutation ID.`);
    // Replacement changes cross the same boundary as pushed ones; an empty list discards the held write.
    changes = Array.isArray(changes) && changes.length === 0 ? [] : parseChanges(changes ?? this.#held.changes(client, id));
    // Resubmitted writes enforce read-only table rules: client mutations cannot modify read-only tables; use mutate instead.
    const readOnly = readOnlyIn(changes, this.#readOnly);
    if (readOnly) throw new Error(`Table ${readOnly} is read-only and cannot be modified by resubmitted client mutations.`);
    const base = this.#log.head();
    const written = new WrittenRows(limit);
    const head = written.record((touched) =>
      commitWrite(
        this.#context,
        null,
        null,
        (changed) => {
          this.#rows.write(this.#query, changes, changed);
          this.#held.remove(client, id);
        },
        { touched },
      ),
    );
    this.#events({ type: 'write.resubmitted', client, id });
    return this.#notify(base, head, { lmids: {} }, written);
  }

  /** Emits chunk.pulled event with row count and character size, returning the chunk. */
  #pulled<T extends Poke | Chunk>(space: 'private' | 'shared', chunk: T, chars: number): T {
    this.#events({ type: 'chunk.pulled', space, rows: chunk.patch.length, chars, last: 'cookie' in chunk });
    return chunk;
  }

  /** Returns shared space bucket rules; throws if called on a private space. */
  #shared() {
    // Never thrown: only the shared space Durable Object pulls shared or builds rounds, and it always opens with bucket rules
    if (!this.#buckets) throw new Error('Space is not configured as a shared space; configure shared options with bucket rules.');
    return this.#buckets;
  }

  commitsOverLimit() {
    return this.#log.overLimit(this.#storage.sql.databaseSize);
  }

  /**
   * Executes one log truncation step, returning true if further truncation steps remain: down to the cap during upkeep chores, or the
   * whole history up to head itself when throughHead is true (clearing it).
   */
  truncate(throughHead = false) {
    return this.#storage.transactionSync(() =>
      this.#log.truncate(this.#storage.sql.databaseSize, throughHead ? 0 : undefined, throughHead),
    );
  }

  /** Returns cumulative billed rows written today (UTC) by client pushes. */
  pushedToday() {
    return this.#daily.today().rows;
  }

  head(): Cookie {
    return this.#log.head();
  }

  /** Determines whether cookie is on current history; off-history cookies require a full pull over HTTP. */
  onHistory(cookie: Cookie) {
    return this.#log.onHistory(cookie);
  }

  /**
   * Constructs a poke notification for online devices from base to head (the final commit in this batch),
   * carrying post-write values from WrittenRows without re-reading the database.
   * Returns Oversized if the payload exceeds limit.
   */
  #notify(base: Cookie, head: Cookie, confirmed: Pick<Poke, 'lmids' | 'held'>, written: WrittenRows): Poke | Oversized {
    const update = { base, cookie: head, ...confirmed };
    const patch = written.ops();
    return patch ? { ...update, patch } : update;
  }

  /**
   * Generates a fanout round for broadcast shards in a shared space:
   * contains rows modified after base with their current and prior bucket memberships.
   * Emits hint without rows if changes exceed limit, if keyless commits occurred, or if base is off history.
   * Defaults to head if base is omitted.
   */
  round(limit: number, base = this.#log.head()): Round {
    const rows = sharedRound(this.#log, this.#reader.tables, this.#shared(), this.#query, base, limit);
    return { base, cookie: this.#log.head(), incarnation: this.#log.incarnation(), ...(rows && { rows }) };
  }
}
