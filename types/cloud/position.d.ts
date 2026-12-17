import type { Cookie, PullRange } from '../protocol/messages.ts';
import { type Key } from '../tables/keys.ts';
/** Primary-key range for range pulls: rows strictly after `after` and up to `until` (whole table if both omitted). */
export type Range = {
    table: string;
    after?: Key;
    until?: Key;
};
/**
 * Reader position: `full` indicates a pull starting from scratch; `round` is the `(from, to]` interval (with `from` null on round 1 of full pulls);
 * `scan` is the active table, bucket (one lane per bucket in shared spaces), and primary key (`after` omitted before first row), undefined once scanning completes;
 * `ranges` contains requested range pull boundaries (incremental round 1 only, sorted by table name);
 * `sub` is the subscription fingerprint for shared spaces (restarting from landed position if subscription changes);
 * `added` scans newly added buckets in the subscription (incremental round 1 only);
 * `tail` tracks commit walking version and items emitted within that version;
 * `seen` is head version when computing the chunk (included in private spaces to detect rollbacks during multi-chunk pulls; omitted at landedAt and supplied on resume; omitted in shared spaces where URLs are cached deterministically);
 * `carried` is caller-supplied state forwarded untouched (e.g. download progress).
 */
export type Position = {
    full: boolean;
    round: {
        from: Cookie | null;
        to: Cookie;
    };
    scan?: {
        table: string;
        bucket?: string;
        after?: Key;
    };
    ranges?: Range[];
    sub?: string;
    added?: true;
    tail: {
        at: Cookie;
        index?: number;
    };
    seen?: Cookie;
    carried?: unknown;
};
/** Current scan location: table name, optional bucket ID, and last scanned primary key. */
export type Scan = NonNullable<Position['scan']>;
/** Serializes a scan point to text: uses identical representation as `scan` in Position. */
export declare const encodeScan: (scan: Scan) => string;
/** Parses a scan point from text: returns undefined on syntax error, invalid shape, or missing primary key columns for a synced table (corrupted scans restart without throwing). */
export declare function decodeScan(text: string, key: Context['key']): Scan | undefined;
/** Serializes a position to canonical cursor text: deterministic field order and key columns sorted by name for unique representations. */
export declare function encodePosition({ full, round, scan, ranges, sub, added, tail, seen, carried }: Position): string;
/**
 * Builds a completed position resting at `cookie` (emitted as `next` on the final chunk in shared spaces with subscription `sub`; also stored on export completion):
 * interval start, watermark, and tail all align at this version; subsequent reads open a new round if tables entered sync after `cookie`, matching incremental pulls.
 * Devices resume from here when receiving a cached final chunk.
 */
export declare const landedAt: (cookie: Cookie, sub?: string) => string;
/** Returns canonical cursor text for a valid position, or undefined if unrecognized. */
export declare function canonicalPosition(text: string): string | undefined;
/** Parses a position from JSON text; returns undefined on syntax error or invalid shape without throwing. */
export declare function decodePosition(text: string): Position | undefined;
/** Verification context: checks whether a cookie exists on current history, and retrieves primary key columns for a synced table (or undefined if not synced). */
export type Context = {
    onHistory: (cookie: Cookie) => boolean;
    key: (table: string) => string[] | undefined;
};
/**
 * Validates an incoming client cursor: verifies JSON structure, primary key column integrity for scan and ranges,
 * and history continuity for all referenced cookies; returns parsed Position, or undefined if unrecognized.
 * Ranges over tables no longer synced (left sync by deployment) stay valid without bounds, as {@link rangesOf} treats them.
 */
export declare function recognize(text: string, { onHistory, key }: Context): Position | undefined;
/** Normalizes requested range pulls by table name: bounds missing primary key columns or targeting unsynced tables degenerate to whole-table scans (broadening without data loss). */
export declare function rangesOf(requested: PullRange[], key: Context['key']): Range[];
//# sourceMappingURL=position.d.ts.map