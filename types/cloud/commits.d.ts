import type { Cookie } from '../protocol/messages.ts';
import { type Query, type Scan } from '../sqlite/storage.ts';
import type { Key } from '../tables/keys.ts';
/**
 * Records and queries commit log entries for a sync space.
 *
 * Each space maintains a single monotonically increasing version number. Every processed write records
 * a commit version containing touched rows ([table, key]) and a random nonce; sync scope changes
 * (dropped tables or columns) are also recorded here alongside data changes. Head versions and touched rows
 * after a given version are queried from this log.
 * Client mutation progress (lmid) is maintained separately in _syncline_client within the same transaction as
 * each client commit, queried by primary key independently of commit log size.
 * Pushed device commits record the client ID, allowing catch-up on connect to discover clients with commits
 * after the device cookie (lmidsSince).
 * The commit log is capped by byte size: truncation trims the oldest commits and records the new floor version's
 * nonce and cumulative bytes in _syncline_low; cookies at or above the floor remain on current history (Truncate in TLA+ models).
 * Operations execute within caller-provided transactions.
 * What it should not know: how row mutations execute or how pull chunks stream.
 * @see https://doc.replicache.dev/strategies/per-space-version
 * @see https://github.com/rocicorp/mono/blob/945ce619249e63381fb51d46c12f0d9e80024860/packages/zero-cache/src/services/mutagen/mutagen.ts
 */
/**
 * Single commit log item: a touched row [table, key] (canonical key representation; shared spaces optionally append bucket arrays [table, key, buckets]),
 * or a dropped table [table, null], or dropped columns [table, null, columns]. Entering tables, added columns, and bucket rule revisions
 * do not record items directly: the scope table records their starting version, which is committed as a keyless commit for pull scans.
 */
export type Entry = [string, Key] | [string, Key, string[]] | [string, null] | [string, null, string[]];
/** Touched items for a single commit. */
export type Keys = Entry[];
/**
 * Extracts touched rows [table, key] from commit entries, skipping dropped table/column entries.
 * Callers pass a write's entries, which are all rows (evolution records drops on its own), so nothing is skipped in practice.
 */
export declare const changedRows: (keys: Keys) => [string, Key][];
/** Cumulative rows written today (UTC calendar day) by device pushes, recorded on device commits. */
export type Used = {
    day: number;
    rows: number;
};
/** Estimated byte overhead per commit log row excluding primary keys (columns, SQLite record header, cell pointer; device commits add client ID). */
export declare const rowOverhead = 72;
/** Stateful commit builder during write execution (begin on Commits): add appends an entry, finish commits the final segment. */
export type Recording = {
    add: (entry: Entry) => void;
    finish: (revise?: (keys: Keys) => Keys) => Cookie;
};
export declare class Commits {
    #private;
    /**
     * chunkRows: changed row threshold between chunk boundaries for shared spaces (undefined for private spaces);
     * floor: minimum commit log byte cap (defaults to commitFloor, reduced in tests).
     */
    constructor(query: Query, scan: Scan, { chunkRows, commitFloor: floor }?: {
        chunkRows?: number | undefined;
        commitFloor?: number | undefined;
    });
    /** Returns the current incarnation nonce of version 0 (created on space initialization, distinct after rebuild for shared spaces). */
    incarnation(): number;
    /** Returns the latest commit cookie, or version 0 if no commits have been recorded. */
    head(): Cookie;
    /** Records a non-device commit from in-memory entries (e.g. dropped tables/columns, or empty array for keyless commits) and returns the resulting version. */
    record(keys: Keys): number;
    /**
     * Begins recording a multi-segment commit during write execution.
     *
     * Appends touched rows via add. When accumulated primary keys exceed keysLimit bytes, a commit row is written
     * and the next segment begins, keeping memory footprint bounded regardless of write size.
     * For shared spaces, records a chunk boundary every chunkRows changed rows.
     * On committing the final segment, updates client lmid in _syncline_client within the caller's transaction.
     * Device cookies only land on the final segment (both pokes and final chunks carry the latest version); intermediate
     * segments appear only in pull cursors.
     * finish retrieves written segments to apply revise (validation, bucket assignment) and writes the final segment
     * (recording a keyless commit if empty, e.g. scope changes), rolling back entirely on error.
     * reserve specifies additional byte allowance per entry during revise, reserved during segment splitting.
     * used specifies cumulative daily written rows for device accounting.
     * Returns the final commit cookie (the new head).
     */
    begin(client: string | null, id: number | null, { used, reserve }?: {
        used?: (() => Used) | undefined;
        reserve?: number;
    }): Recording;
    /**
     * Returns the most recently recorded daily writes (including the commit row itself); day 0, a day long past, when no device write was
     * recorded.
     */
    used(): Used;
    /**
     * Returns the latest chunk boundary (watermark for shared space full pulls); version 0 if no boundary exists, or the earliest commit after truncation.
     * Devices starting full pulls around the same time snap to the same watermark to share cached pull URLs.
     * @see https://github.com/electric-sql/electric/blob/3f9809fb0bd894cb74470d434749673492ad7acf/packages/sync-service/lib/electric/shape_cache/log_chunker.ex
     */
    watermark(): Cookie;
    /**
     * Determines whether the cookie lies on the current history: the version exists (between floor and head) and the nonce matches.
     * Mismatched nonces (e.g. rolled back by point-in-time recovery) or cookies below the floor return false, requiring a full pull.
     */
    onHistory({ version, nonce }: Cookie): boolean;
    /** Returns the highest processed mutation ID (lmid) for client, or 0 if the client has not pushed writes. */
    lmid(client: string): number;
    /**
     * Returns a client -> lmid map for clients with commits after from (LmidsSince in TLA+ models).
     * Scans client IDs in commits after from and queries _syncline_client by primary key, bounded to at most ~3x the commit count in that range.
     * from must be on the current history.
     */
    lmidsSince(from: number): {
        [k: string]: number;
    };
    /** Returns a client -> lmid map for the specified clients, passing clients as a JSON array to avoid parameter binding limits. */
    lmidsOf(clients: Iterable<string>): {
        [k: string]: number;
    };
    /** Returns cumulative primary key bytes up to version; version must be on current history. */
    bytesAt(version: number): number;
    /** Estimates commit log byte size: cumulative key bytes above floor plus per-row overhead (rowOverhead). */
    bytes(): number;
    /** Determines whether commit log size exceeds its limit: at least floor bytes, or 1/4 of data size (databaseSize minus log size). */
    overLimit(databaseSize: number): boolean;
    /**
     * Executes one log truncation step within a caller transaction: trims up to truncateRows commits and truncateBytes key bytes,
     * down to 3/4 of the cap (target, derived from databaseSize by default), preserving head unless throughHead.
     * Records the last deleted commit as the new floor in _syncline_low.
     * throughHead lets the floor reach head itself: head's row stays, as head() and the next commit read it, with its keys emptied, as no
     * cookie between the floor and head remains to read them; only a cookie at head stays on history.
     * Returns true if more commits remain to be truncated.
     */
    truncate(databaseSize: number, target?: number, throughHead?: boolean): boolean;
    /**
     * Returns a batch of commits after from, ordered by version, bounded by batchRows commits and ~readBytes primary key bytes (see
     * {@link under}), read in one statement; read reports the rows it stepped.
     */
    after(from: number): {
        commits: {
            cookie: {
                version: number;
                nonce: number;
            };
            keys: Keys;
        }[];
        read: number;
    };
}
//# sourceMappingURL=commits.d.ts.map