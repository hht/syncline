import { type SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Query, Reject } from '../sqlite/storage.ts';
/**
 * Schema constraint validation and Standard Schema evaluation for synced rows.
 * Validates SQLite column primitives (affinity types, NOT NULL, booleans, timestamps, enums, length, JSON)
 * and decodes rows to evaluate developer-provided Standard Schema validators synchronously.
 * Row validation evaluates the entire row after writes commit.
 * Only TEXT, INTEGER, and REAL affinities are supported; BLOB and 64-bit bigints are rejected.
 * @see https://sqlite.org/datatype3.html#determination_of_column_affinity
 * @see https://standardschema.dev
 * @see https://tanstack.com/db/latest/docs/guides/schemas
 * @see https://docs.powersync.com/sync/types
 */
/** Standard Schema interface subset for synchronous validation. */
export type StandardSchema = {
    readonly '~standard': {
        readonly version: 1;
        readonly vendor: string;
        validate(value: unknown): StandardResult | Promise<StandardResult>;
    };
};
type StandardResult = {
    readonly value: unknown;
    readonly issues?: undefined;
} | {
    readonly issues: ReadonlyArray<{
        readonly message: string;
        readonly path?: ReadonlyArray<PropertyKey | {
            readonly key: PropertyKey;
        }> | undefined;
    }>;
};
/** Validation mapping associating Drizzle tables with Standard Schema validators. */
export type Validation = ReadonlyMap<SQLiteTable, StandardSchema>;
/** Validation issue recording property path and error message. */
export type Issue = {
    path: (string | number)[];
    message: string;
};
/**
 * Schema validation error thrown when row values violate column constraints or Standard Schema rules.
 * Causes pushed mutations to be held and rolls back local or server writes.
 */
export declare class ValidationError extends Reject {
    readonly table: string;
    readonly issues: Issue[];
    constructor(table: string, issues: Issue[]);
}
/**
 * Resolves SQLite column affinity (integer, real, text) following SQLite type affinity rules.
 * Returns undefined for BLOB or numeric affinities.
 * @see https://sqlite.org/datatype3.html#determination_of_column_affinity
 */
export declare function affinityOf(sqlType: string): 'integer' | 'real' | 'text' | undefined;
/**
 * Resolves the SQLite storage type for a declared Drizzle column, checking first the length its type declares ({@link lengthOf}).
 * Only integer, real, and text storage types are supported in STRICT sync tables.
 * @see https://sqlite.org/datatype3.html#determination_of_column_affinity
 * @see https://sqlite.org/stricttables.html
 * @see https://docs.powersync.com/usage/sync-rules/types
 */
export declare function storageTypeOf(table: string, column: SQLiteColumn): 'integer' | 'real' | 'text';
/**
 * Largest magnitude a timestamp column holds, which Drizzle reads as a Date: a Date holds times within 8.64e15 ms of 1970, and a number
 * past that reads as an invalid Date. Undefined for other columns.
 * @see https://tc39.es/ecma262/#sec-time-values-and-time-range
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/columns/integer.ts
 */
export declare function dateRangeOf(column: SQLiteColumn): 8640000000000 | 8640000000000000 | undefined;
/**
 * Most UTF-16 code units a text column holds, as `text({ length })` declares it, or undefined without one. Drizzle passes the option
 * through unchecked, so this throws unless it is a positive integer of at most {@link maxTextLength}.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/column.ts
 */
export declare function lengthOf(table: string, column: SQLiteColumn): number | undefined;
/**
 * Throws when a synced column's static default breaks the column's own rules: every write leaving the column out would fail, and a
 * cloud adding the column would fill every existing row with it, so it runs before any table is created. Checked as SQLite reads the
 * default back (booleans and bigints as numbers); a default of another type than the column's, which a STRICT table converts, is left
 * to SQLite.
 */
export declare function checkDefault(table: string, column: SQLiteColumn): void;
/** Row validator enforcing column constraints, primary key sizes, and Standard Schema rules. */
export declare class Validator {
    #private;
    /** Tables are synced tables; localOnly are local-only tables, which only {@link Validator.checkSchema} checks. */
    constructor(tables: SQLiteTable[], validation?: Validation, localOnly?: SQLiteTable[]);
    /**
     * Validates an updated row of a synced table by primary key, throwing ValidationError on constraint violations, among them synced
     * columns totaling more than rowBytes (an issue with an empty path). Returns the stored row's synced columns, or undefined if deleted.
     */
    check(query: Query, table: string, row: Record<string, unknown>): Record<string, unknown> | undefined;
    /** Validates a row against the table's Standard Schema validator synchronously. */
    checkSchema(table: string, stored: Record<string, unknown>): void;
}
export {};
//# sourceMappingURL=validation.d.ts.map