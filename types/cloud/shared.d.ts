import type { Chunk, Cookie, Poke, Reset, Value } from '../protocol/messages.ts';
import type { PullRequest } from '../protocol/pull-url.ts';
import type { Query } from '../sqlite/storage.ts';
import type { TableReads } from './batches.ts';
import type { BucketRows, Tally } from './bucket-rows.ts';
import { type Buckets, type Subscription } from './buckets.ts';
import { type Commits, type Keys } from './commits.ts';
import type { Reader } from './reader.ts';
import type { BucketRules } from './rules.ts';
/**
 * Emits chunks and shard broadcast rounds for shared spaces according to subscriptions:
 * reader executes queries filtered by device subscription.
 * Chunks are designed for edge cache sharing across devices with identical subscriptions:
 * requests supply cookie, landed subscription (`landed`, emitted on final chunks and echoed back by devices), and mid-chunk pagination position;
 * when a plan's subscription diverges from the request (token changed), sync restarts from the cookie and landed subscription:
 * removing buckets triggers a full pull, while adding buckets scans only the newly added buckets (Start in model/Shared.tla).
 * Full pull watermark snaps to the nearest chunk boundary; incremental pulls take the maximum of the chunk boundary and cookie,
 * coalescing requests from devices connecting around the same time to identical cache URLs;
 * off-history cookies or unrecognized cursors (forged, rebuilt space, or truncated log) return a reset response instructing devices to clear and re-pull.
 * Each chunk includes `seen` (head version at chunk computation); final chunks additionally include `next` (resting at the final version) and subscription:
 * if the final chunk was served from a stale edge cache entry earlier than already staged chunks, the device continues pulling from `next` with `atLeast` floor.
 * Intermediate chunks of full pulls carry progress: total is computed on the first chunk as the sum of rows across subscribed buckets,
 * and downloaded tracks scanned rows, carried in cursors (matching URLs report identical progress); omitted if counting is incomplete.
 * Commit log entries record row bucket memberships before and after each write, used to filter changes per WebSocket connection on broadcast shards.
 * What this module should not know: write execution and logging, edge HTTP caching, shard message dispatch, or WebSocket fanout.
 * @see https://electric-sql.com/docs/api/http
 * @see https://docs.powersync.com/architecture/powersync-protocol
 */
/** Shared space configuration: bucket rules; chunk boundary frequency in changed rows (`chunkRows`), aligning full-pull watermarks. */
export type Shared = {
    buckets: BucketRules;
    chunkRows?: number | undefined;
};
/** Default changed-row interval for shared space chunk boundaries: under continuous writes, full-pull watermarks step approximately every this many rows, sharing cached chunks across newly onboarding devices. */
export declare const defaultRows = 1000;
/**
 * Captures pre-write bucket memberships for server writes: evaluates pre-write state; deletes evaluate pre-delete row values in RETURNING clauses (including cascade deletes);
 * multiple changes to the same row in a single write evaluate against the initial pre-write state.
 */
export declare const bucketsBefore: (buckets: Buckets, query: Query) => {
    before: (table: string, key: Record<string, Value>) => string[];
    readback: {
        columns: (name: string) => string;
        before: (row: Record<string, Value>) => string[];
    };
};
/** Reporting callback for shared space chunks and resets. */
type SharedReport = {
    reset: (cookie: Cookie | null) => void;
    pulled: <T extends Poke | Chunk>(chunk: T, chars: number) => T;
};
/** Subscription state for a device in a shared space: canonical bucket list (within subscriptionBytes limit for connection attachments) and its fingerprint. */
export type Subscribed = {
    subscription: Subscription;
    sub: string;
};
/** Pulls one chunk for a shared space: `subscribed` contains device subscription, bucket rules, and bucket row counter; bounds chunk by `limit` characters. */
export declare function pullShared(commits: Commits, reader: Reader, request: PullRequest, subscribed: Subscribed & {
    buckets: Buckets;
    rows: BucketRows;
}, limit: number, report: SharedReport): Poke | Chunk | Reset;
/**
 * A batch of shared space changes dispatched to broadcast shards: rows modified between `base` and `cookie`,
 * filtered by shards against each connection's subscription (each row delivered if in subscribed buckets before or after the change,
 * emitting values if present and del if removed).
 * Omitted `rows` indicates changes exceeded budget, unkeyed commits occurred (rule changes or table evolution),
 * or `base` is off history: shards push hints prompting devices to pull over HTTP (via edge cache).
 * `incarnation` is the space's version 0 random nonce, changing on rebuild.
 */
export type Round = {
    base: Cookie;
    cookie: Cookie;
    incarnation: number;
    rows?: RoundRow[];
};
/** A row modified within a round: `row` is current value (omitted if removed), `now` is current buckets, and `touched` lists all buckets occupied before or after change. */
type RoundRow = {
    table: string;
    key: Record<string, unknown>;
    row?: Record<string, unknown>;
    now: string[];
    touched: string[];
};
/**
 * Collects modified rows in a shared space round for broadcast shards: all rows modified between `base` and head,
 * with current values, current buckets, and touched buckets across the interval (from commit log), filtered by shards per connection subscription.
 * Returns undefined if changes cannot be read in full (touchedSince), commit keys exceed limit bytes, serialized row JSON exceeds limit characters,
 * or base is off history: shards push hints prompting devices to pull over HTTP.
 */
export declare function sharedRound(commits: Commits, tables: TableReads, buckets: Buckets, query: Query, base: Cookie, limit: number): RoundRow[] | undefined;
/** Attaches post-write bucket memberships to each commit item on server write completion, reporting pre/post buckets to tally for row counts. */
export declare function withBuckets(buckets: Buckets, query: Query, keys: Keys, tally: Tally): Keys;
export {};
//# sourceMappingURL=shared.d.ts.map