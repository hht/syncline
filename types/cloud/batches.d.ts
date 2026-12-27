import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Op } from '../protocol/messages.ts';
import type { Query, Scan } from '../sqlite/storage.ts';
import { type Key } from '../tables/keys.ts';
import { type Buckets, type Lane } from './buckets.ts';
/**
 * Reads bounded batches by row count and byte size on the cloud (for pulls, catch-up, and notices,
 * where tables can be large and a single row can approach individual value limits): reads each row once, sizing it from its values,
 * stepping until the batch reaches its byte budget, keeping only one batch in memory at a time; reads synced tables sequentially
 * by primary key (one lane per bucket in shared spaces), returning dispatched columns and current row values.
 * What this module should not know: who receives the rows or how chunks are split.
 */
/**
 * Steps on while the rows taken total less than `budget` by `size`, by default the byte size in a row's first column: so a row is taken
 * when the rows before it total less than the budget, and always the first. A new function per read, as it sums what it has seen.
 * Laws: through a Scan over rows of sizes s1, s2, ..., it takes the first k rows, k the least index with s1 + ... + sk at least the
 * budget, or every row when none reaches it.
 */
export declare function under(budget: number, size?: (row: unknown[]) => number): (row: unknown[]) => boolean;
/**
 * Returns the bytes a row's values take as octet_length counts them: UTF-8 bytes of text, bytes of a blob, and the characters of a
 * number's text, which SQLite and JavaScript may write differently (`1e+21` and `1.0e+21`), close enough for a read budget.
 */
export declare function rowSize(row: unknown[]): number;
/** Single lane covering the whole table (private spaces). */
export declare const wholeTable: Lane;
/**
 * Query helper for reading synced tables: reads rows along a lane in batches by primary key and fetches current row values, ordered by table name.
 */
export declare class TableReads {
    #private;
    constructor(query: Query, scan: Scan, tables: SQLiteTable[]);
    /** Synced tables with their primary key columns, sorted by table name (matching reader scan order). */
    order(): {
        table: string;
        key: string[];
    }[];
    /** Primary key columns for the table, or undefined if not a synced table. */
    key(table: string): string[] | undefined;
    /** Reads rows of a synced table after primary key `after` (up to `until`) along a lane in batches by primary key; reports rows read per batch. */
    rows(table: string, after: Key | undefined, until?: Key, { where, bindings, fixed }?: Lane): Generator<{
        rows: {
            key: Key;
            row: {
                [k: string]: unknown;
            };
        }[];
        read: number;
    }, void, unknown>;
    /** Returns the current row op: `put` if present and visible (in one of the subscribed buckets for shared spaces), otherwise `del`. */
    current(table: string, key: Key, visible?: {
        buckets: Buckets;
        subscribed: ReadonlySet<string>;
    }): Op;
}
//# sourceMappingURL=batches.d.ts.map