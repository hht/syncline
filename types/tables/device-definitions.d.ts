import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { foreignKeysOf, type Index } from './table-definitions.ts';
/** Schema metadata passed to Rust for device database initialization. */
export type TableDefinition = {
    name: string;
    columns: {
        name: string;
        field: string;
        storage: 'integer' | 'real' | 'text';
        notNull: boolean;
        default: string | undefined;
        boolean: boolean;
        dateRange: number | undefined;
        values: string[] | undefined;
        length: number | undefined;
        json: boolean;
    }[];
    key: string[];
    indexes: Index[];
    foreignKeys: ReturnType<typeof foreignKeysOf>;
};
/** Builds table definitions passed to the Rust device core for local SQLite initialization, checked as {@link checkDeclared} checks them. */
export declare function deviceDefinitions(tables: SQLiteTable[], kind?: {
    localOnly?: boolean;
}): TableDefinition[];
//# sourceMappingURL=device-definitions.d.ts.map