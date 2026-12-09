import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
/**
 * Throws unless every foreign key of the synced tables of a space references the primary key of one of them: offline devices cannot keep
 * any other column unique, so a row referencing one by value would have no single parent, and a parent outside the space is missing on
 * the other side, so every write would lack its parent. Checked before any table is created: a column added for a refused reference
 * would refuse the corrected declaration as a changed storage type.
 */
export declare function checkParents(tables: SQLiteTable[]): void;
/**
 * Validates declared schema tables before database initialization.
 * Verifies identifier naming rules, table names unique ignoring case, primary key presence, storage
 * affinities, and that foreign key columns are stored as the columns they reference.
 * Tables are synced tables, which must not use autoIncrement nor a default their own rules refuse, unless `localOnly` says they stay on the device.
 * @see https://sqlite.org/json1.html#path_arguments
 * @see https://tc39.es/ecma262/#sec-ordinaryownpropertykeys
 * @see https://sqlite.org/sessionintro.html
 */
export declare function checkDeclared(tables: SQLiteTable[], { localOnly }?: {
    localOnly?: boolean | undefined;
}): void;
/**
 * Throws unless a table declares a primary key listing each column once: SQLite keeps a column listed twice once, so the stored key
 * would never match the declared one again. `rule` says why a key is required.
 */
export declare function checkPrimaryKey(table: SQLiteTable, rule: string): void;
//# sourceMappingURL=declared.d.ts.map