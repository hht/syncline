import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Change, type Chunk, type Cookie, type Poke, type Reset } from '../protocol/messages.ts';
import { type Pushed } from '../protocol/parse.ts';
import type { PullRequest } from '../protocol/pull-url.ts';
import { type CloudStorage } from '../sqlite/storage.ts';
import { type Declaration } from '../tables/declaration.ts';
import { type Validation } from '../tables/validation.ts';
import { BucketRows } from './bucket-rows.ts';
import { type Events } from './events.ts';
import { type SpaceChecksum } from './pulls.ts';
import { type Round, type Shared, type Subscribed } from './shared.ts';
import type { Transaction } from './transaction.ts';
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
export declare class Space {
    #private;
    readonly bucketRows: BucketRows | undefined;
    /** Declared schema and retired names: evaluates client compatibility and strips retired entries from pushed writes. */
    readonly declaration: Declaration;
    readonly retired: ReadonlySet<string>;
    /** Prior head cookie before scope changes on open (entered tables, bucket rule revisions); undefined if unchanged. */
    readonly evolvedFrom: Cookie | undefined;
    constructor(storage: CloudStorage, tables: SQLiteTable[], options?: SpaceOptions);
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
    /** The pushed writes not executed or held yet: a device sends one again until it hears of its confirmation. */
    unexecuted(mutations: Pushed[]): Pushed[];
    /**
     * Executes a server write transaction (imports, webhooks, etc., without client origin) and broadcasts notifications.
     * Cascades deletions along foreign keys; throws Reject if foreign keys remain unsatisfied after execution.
     * Rolls back completely on error without recording a commit.
     * Omits poke construction (Oversized) when JSON payload exceeds limit or when limit is 0 (no online devices).
     */
    mutate(write: (tx: Transaction) => void): Poke;
    mutate(write: (tx: Transaction) => void, limit: number): Poke | Oversized;
    /** Fetches a pull chunk for an HTTP pull. */
    pull(request: PullRequest, limit: number): Poke | Chunk;
    /**
     * Builds the catch-up of a connection whose cookie is on history, returning the message `encode` makes of it, or undefined when the
     * catch-up takes more than one chunk or `encode` refuses it, as past the size of a message: the device then gets a hint, and pulls.
     * Only a catch-up returned counts as a pulled chunk.
     */
    catchUp<T>(cookie: Cookie, limit: number, encode: (poke: Poke) => T | undefined): T | undefined;
    /** Polls a chunk for an external consumer/exporter without emitting client pull events. */
    poll(position: string | undefined, limit: number): {
        ops: import("../protocol/messages.ts").Op[];
        next: string;
        done: boolean;
    };
    /**
     * Fetches a pull chunk for a shared space according to authorized bucket subscriptions.
     * Responses include subscription hash and space incarnation.
     */
    pullShared(request: PullRequest, subscribed: Subscribed, limit?: number): Poke | Chunk | Reset;
    /** Lists held writes in chronological order; see HeldWrites.list for pagination. */
    held(batch?: {
        limit?: number;
        after?: number;
    }): ({
        client: string;
        id: number;
        reason: string;
    } & {
        version: number;
        at: number;
        changes: unknown;
    })[];
    /**
     * Resubmits a held write as a server commit after repairing data or code.
     * Executes changes as row mutations without client ID; on success, clears the held record and broadcasts notifications.
     * Defaults to stored raw changes; throws and remains held if execution fails.
     */
    resubmit(client: string, id: number, changes?: Change[]): Poke;
    resubmit(client: string, id: number, changes: Change[] | undefined, limit: number): Poke | Oversized;
    commitsOverLimit(): boolean;
    /**
     * Executes one log truncation step, returning true if further truncation steps remain: down to the cap during upkeep chores, or the
     * whole history up to head itself when throughHead is true (clearing it).
     */
    truncate(throughHead?: boolean): boolean;
    /** Returns cumulative billed rows written today (UTC) by client pushes. */
    pushedToday(): number;
    head(): Cookie;
    /** Determines whether cookie is on current history; off-history cookies require a full pull over HTTP. */
    onHistory(cookie: Cookie): boolean;
    /**
     * Generates a fanout round for broadcast shards in a shared space:
     * contains rows modified after base with their current and prior bucket memberships.
     * Emits hint without rows if changes exceed limit, if keyless commits occurred, or if base is off history.
     * Defaults to head if base is omitted.
     */
    round(limit: number, base?: Cookie): Round;
}
export {};
//# sourceMappingURL=space.d.ts.map