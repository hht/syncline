import { type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Value } from '../protocol/messages.ts';
/**
 * Primary key extraction, canonical serialization, size estimation, and SQL range comparisons.
 * Extracts primary key columns from Drizzle tables, normalizes key object ordering, and generates row-value range predicates.
 */
/** Primary key mapping column names to values. */
export type Key = Record<string, unknown>;
/**
 * Extracts primary key columns from a Drizzle table definition, `[field, column]`, in the order `primaryKey()` lists them, which Drizzle
 * keeps: a key ordered otherwise would leave the integrator's chosen leading column out of the key index.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/primary-keys.ts
 */
export declare function primaryKey(table: SQLiteTable): [string, SQLiteColumn][];
/** Returns primary key SQL column names in key order. */
export declare const keyColumns: (table: SQLiteTable) => string[];
/** Extracts primary key columns from a row object. */
export declare const keyOf: (columns: readonly string[], row: Record<string, unknown>) => Record<string, Value>;
/**
 * Canonicalizes a primary key dictionary by sorting column keys alphabetically.
 * Ensures consistent serialization for commit logs, row IDs, and pagination positions.
 */
export declare const canonicalKey: (key: Record<string, unknown>) => Record<string, Value>;
/**
 * Builds a SQL WHERE predicate and parameter bindings matching primary keys within a range using SQLite row values.
 * `fixed` gives key columns every matching row holds at one value (a bucket's equality columns): a bound holding that value in such a
 * column, wherever it sits in the key, compares only the other columns, as they order the matching rows alike, and SQLite uses a row
 * value as an index range only when it starts at the first index column without an equality constraint.
 * @see https://sqlite.org/rowvalue.html
 * @see https://github.com/sqlite/sqlite/blob/version-3.50.4/src/where.c (whereRangeVectorLen: a row value's first element ranges over index column nEq)
 */
export declare function inRange(columns: readonly string[], { key, after, until, fixed, }: {
    key: readonly string[];
    after?: Key | undefined;
    until?: Key | undefined;
    fixed?: ReadonlyMap<string, unknown> | undefined;
}): {
    where: string;
    bindings: unknown[];
};
/** Computes the UTF-8 byte length of a primary key serialized as JSON. */
export declare const keyBytesOf: (key: Record<string, unknown>) => number;
/** Computes a unique string identifier `[table, canonicalKey]` for deduplicating row operations in chunks and notifications. */
export declare const rowId: (table: string, key: Record<string, unknown>) => string;
/** Removes all tracked row IDs for a table from the sent set when the table is dropped or rescanned. */
export declare function forgetTable(sent: Set<string>, table: string): void;
//# sourceMappingURL=keys.d.ts.map