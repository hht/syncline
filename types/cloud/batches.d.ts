import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Op } from '../protocol/messages.ts';
import type { Query } from '../sqlite/storage.ts';
import { type Key } from '../tables/keys.ts';
import { type Buckets, type Lane } from './buckets.ts';
/**
 * Reads bounded batches by row count and byte size on the cloud (for pulls, catch-up, and notices,
 * where tables can be large and a single row can approach individual value limits): reads each row's
 * byte size before fetching the body, keeping only one batch in memory at a time; reads synced tables sequentially
 * by primary key (one lane per bucket in shared spaces), returning dispatched columns and current row values.
 * What this module should not know: who receives the rows or how chunks are split.
 */
/**
 * Reads byte sizes first (`bytes` column) and takes the first few rows when fetching bodies: includes a row
 * if the accumulated byte size prior to it is below the budget, always taking at least one if present.
 * Uses `octet_length` so SQLite reads only record headers for large values stored on overflow pages.
 * @see https://github.com/sqlite/sqlite/blob/version-3.50.4/src/vdbe.c#L3187 (OPFLAG_BYTELENARG in OP_Column)
 */
export declare function within(sizes: Record<string, unknown>[], budget: number): number;
/** Single lane covering the whole table (private spaces). */
export declare const wholeTable: Lane;
/**
 * Query helper for reading synced tables: reads rows along a lane in batches by primary key and fetches current row values, ordered by table name.
 */
export declare class TableReads {
    #private;
    constructor(query: Query, tables: SQLiteTable[]);
    /** Synced tables with their primary key columns, sorted by table name (matching reader scan order). */
    order(): {
        table: string;
        key: string[];
    }[];
    /** Primary key columns for the table, or undefined if not a synced table. */
    key(table: string): string[] | undefined;
    /** Reads rows of a synced table after primary key `after` (up to `until`) along a lane in batches by primary key; reports rows read per batch (once for measuring byte size, once for fetching bodies). */
    rows(table: string, after: Key | undefined, until?: Key, { where, bindings, fixed }?: Lane): Generator<{
        rows: {
            key: Key;
            row: Record<string, unknown>;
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