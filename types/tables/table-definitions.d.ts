import { type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Storage } from '../sqlite/storage.ts';
/**
 * SQLite table and index creation matching Drizzle schema definitions.
 * Table creation in existing databases only adds new columns and indexes without dropping or altering existing structures.
 * Device tables are STRICT and create declared indexes plus indexes on the first column of every foreign key.
 * Cloud tables are STRICT and WITHOUT ROWID, omitting declared indexes to reduce per-row write amplification,
 * while creating composite indexes covering all columns of foreign keys and bucket rule conditions.
 * Both ends omit NOT NULL and foreign key constraints from CREATE TABLE to support additive schema evolution.
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 * @see https://sqlite.org/stricttables.html
 */
/** Schema mapping table names to Drizzle SQLite tables. */
export type Schema = Record<string, SQLiteTable>;
/** Returns the table name for a Drizzle SQLite table definition. */
export declare const tableName: (table: SQLiteTable) => string;
/**
 * Formats a static column default value as a SQL literal, or undefined without one; SQL expressions, numbers that are not finite, and text
 * holding a NUL or a lone surrogate throw. A default of null is no default for every column, as SQLite stores both alike: mapped as a
 * value, it would become 0 for a boolean, the text null for JSON, and fail for a timestamp. So is one mapped to undefined, which holds no
 * value: written out, it would be the text undefined.
 */
export declare function defaultOf(column: SQLiteColumn): string | undefined;
export type Index = {
    name: string;
    columns: string[];
    where?: string;
};
/** Prefix for bucket rule indexes created on the cloud. */
export declare const bucketIndexPrefix: (table: string) => string;
/** Returns foreign key references defined on a Drizzle table. */
export declare const foreignKeysOf: (table: SQLiteTable) => {
    columns: string[];
    parent: string;
    to: string[];
}[];
/** Throws if a table name starts with the prefix of internal tables, in any case, as SQLite matches table names ignoring it. */
export declare function checkReserved(tables: SQLiteTable[]): void;
/**
 * Initializes cloud tables and returns deferred index creation statements for background upkeep.
 * Creates WITHOUT ROWID tables, adds missing columns, and creates foreign key and bucket indexes; `bucketIndexes` gets each table once it
 * exists, with the names of the indexes already built. `checked` runs once the declarations passed their checks, before any write.
 */
export declare function defineTables(storage: Storage, tables: SQLiteTable[], syncedTables?: SQLiteTable[], bucketIndexes?: (table: string, built: ReadonlySet<string>) => Index[], checked?: () => void): string[];
//# sourceMappingURL=table-definitions.d.ts.map