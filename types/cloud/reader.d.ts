import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Cookie, Op, PullRange } from '../protocol/messages.ts';
import type { Query, Scan } from '../sqlite/storage.ts';
import { TableReads } from './batches.ts';
import type { Commits } from './commits.ts';
import { type Position } from './position.ts';
import { type Budget, type Visible } from './read-step.ts';
/**
 * Stateless pull reader: advances by one bounded chunk from an arbitrary position, shared across private and shared spaces.
 * Each round scans first, then walks commit tail:
 * the scan set includes tables entering sync (or modifying columns/bucket rules) between the round's start and watermark
 * that remain in sync (full pull round 1 scans all synced tables at watermark), scanned in primary-key order with tables dropped before emitting visible rows;
 * round 1 of incremental pulls incorporates requested range pull bounds, dropping and scanning only requested key intervals (following checksum mismatches);
 * tail walking steps from tail version to head, skipping entries covered by the round's scan set;
 * if tables enter sync while chasing head, opens another round with watermark advancing to head.
 * Halts when budget is reached (row reads, including skipped entries, or serialized characters, past which it still skips entries sending nothing), advancing even if 0 rows qualify.
 * Position travels with the cursor without cloud storage; cursors referencing off-history cookies
 * (due to point-in-time recovery, log truncation, or shared space rebuild) fail recognition, allowing callers to full-pull or reset.
 * Shared spaces restrict visibility to subscribed buckets (Visible): scanning proceeds lane by lane (emitting current values per bucket),
 * fetches current values only for visible rows (emitting del if hidden), and restricts tail walking to entries touching subscribed buckets;
 * round 1 of incremental pulls scans newly added buckets without table drops.
 * Follows HandlePull and FinalRows in model/Private.tla, and Chunks in Shared.tla.
 * What this module should not know: chunk response formatting (fields beyond cursor, client lmids, held writes), or push notifications.
 */
/** Chunk read result: `ops` contains emitted ops totaling `chars` characters; `next` is the cursor to resume (or `at` when head is reached). */
export type Read = {
    ops: Op[];
    chars: number;
} & ({
    next: string;
} | {
    at: Cookie;
});
/**
 * Reader start configuration: `position` is starting position, `fresh` indicates first chunk of a plan (emitting clear on full pulls),
 * `carried` is forwarded state from previous cursor, and `head` is head cookie at plan initialization (reused within synchronous calls).
 */
export type Begun = {
    position: Position;
    fresh: boolean;
    carried?: unknown;
    head?: Cookie;
};
export declare class Reader {
    #private;
    /** Synced table read interface: scans, fetches current values, and supplies checksum tables. */
    readonly tables: TableReads;
    constructor(query: Query, scan: Scan, tables: SQLiteTable[], commits: Commits);
    /**
     * Polls a chunk for an external consumer (Exporter), bounded by `limit` op characters:
     * resumes from `position` if valid and on history; starts full pull if omitted or invalid;
     * attaches `seen` to detect PITR rollbacks. Returns next position, settling at {@link landedAt} on completion (`done`).
     */
    poll(position: string | undefined, limit: number): {
        ops: Op[];
        next: string;
        done: boolean;
    };
    /**
     * Initializes a reader plan: `from` is incremental start (null for full pulls with table clear);
     * watermark `to` bounds entering tables scanned in this round (head for private spaces; latest chunk boundary for shared spaces to align edge cache URLs);
     * tail walks from start version (or watermark for full pulls); `ranges` contains requested range pull bounds.
     */
    start(from: Cookie | null, to: Cookie, ranges?: PullRange[]): Position;
    /** Validates an echoed cursor against current history and synced table primary keys; returns undefined if unrecognized. */
    resume(text: string): Position | undefined;
    /**
     * Reads one chunk from `position`: `fresh` emits clear on full pull start; `visible` restricts shared space rows.
     * `carry` computes opaque progress state from chunk stats (chars, scanned rows, full flag, tail version, prior carried) forwarded in `next`.
     */
    read({ position, fresh, carried, head }: Begun, budget: Budget, { visible, carry, }?: {
        visible?: Visible;
        carry?: (read: {
            chars: number;
            scanned: number;
            full: boolean;
            at: Cookie;
            carried: unknown;
        }) => unknown;
    }): Read;
}
//# sourceMappingURL=reader.d.ts.map