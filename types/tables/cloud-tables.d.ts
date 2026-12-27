import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
/**
 * Combines synced tables with cloud tables: a cloud table replaces the synced table of the same name, and the others are cloud-only.
 * Throws unless the cloud tables have different names, and each replacing one declares every column of the synced table with its storage type and default, and its
 * primary key with the key columns in the same order, and no key column taking `$onUpdate`. Its own foreign keys are not enforced, as
 * cascades follow the schema, though their columns are indexed.
 */
export declare function cloudTables(tables: SQLiteTable[], cloud: SQLiteTable[]): SQLiteTable<import("drizzle-orm/sqlite-core").TableConfig>[];
//# sourceMappingURL=cloud-tables.d.ts.map