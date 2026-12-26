import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
/**
 * Throws unless every foreign key of the synced tables of a space references the primary key of one of them: offline devices cannot keep
 * any other column unique, so a row referencing one by value would have no single parent, and a parent outside the space is missing on
 * the other side, so every write would lack its parent. Checked before any table is created: a column added for a refused reference
 * would refuse the corrected declaration as a changed storage type.
 */
export declare function checkParents(tables: SQLiteTable[]): void;
/**
 * Throws for what a table declares that Syncline does not create, so that it would silently not hold: a column type holding more than a
 * type name (a collation or a constraint), a generated column, a check, and a unique column, constraint, or index. Synced and local-only
 * columns are created with their storage type alone, cloud-only columns with their type, and no table with these constraints; a cloud
 * table gets no declared index.
 * @see https://sqlite.org/lang_createtable.html#column_definitions
 */
export declare function checkCreatable(table: SQLiteTable): void;
/**
 * Throws for a key column of a synced table, or of the cloud table replacing one, taking `$onUpdate`: Drizzle sets it on every update and
 * upsert, so the key a server write records as its own, the one it was given, would not be the key stored, and devices would never
 * receive the row.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/dialect.ts (buildUpdateSet)
 */
export declare function checkUpdated(table: SQLiteTable): void;
/** Throws, naming where they are declared, unless the tables have different names, ignoring case, as SQLite matches table names. */
export declare function checkDistinct(tables: SQLiteTable[], where?: string): void;
/**
 * Validates declared schema tables before database initialization.
 * Verifies identifier naming rules, table names unique ignoring case, primary key presence, storage
 * affinities, and that foreign key columns are stored as the columns they reference.
 * Tables are synced tables, which must not use autoIncrement, a default their own rules refuse, `$onUpdate` on a key column, nor a foreign
 * key action but cascade, unless `localOnly` says they stay on the device. No table declares what Syncline would not create.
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