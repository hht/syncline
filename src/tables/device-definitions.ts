import { getColumns, is, SQL } from 'drizzle-orm';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { checkDeclared } from './declared.ts';
import { keyColumns } from './keys.ts';
import { checkReserved, defaultOf, foreignKeysOf, type Index } from './table-definitions.ts';
import { dateRangeOf, lengthOf, storageTypeOf } from './validation.ts';

// What the Rust device core receives for each declared table, checked as the device needs before it creates any table.
// What it must not know: how the device creates tables from them, or anything of cloud tables.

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

// Resolves declared table indexes, requiring simple non-unique column indexes.
function declaredIndexes(table: SQLiteTable): Index[] {
  const { name, indexes } = getTableConfig(table);
  return indexes.map(({ config }) => {
    const columns = config.columns.map((column) => {
      if (is(column, SQL))
        throw new Error(`Table ${name} index ${config.name} uses an expression, which is not supported; index column names directly`);
      return column.name;
    });
    // Unique constraints on synced tables are enforced exclusively via primary keys.
    if (config.unique) throw new Error(`Table ${name} index ${config.name} is UNIQUE: synced tables only allow primary key uniqueness`);
    if (config.where) throw new Error(`Table ${name} index ${config.name} has a WHERE clause, which is not supported`);
    return { name: config.name, columns };
  });
}

/** Builds table definitions passed to the Rust device core for local SQLite initialization, checked as {@link checkDeclared} checks them. */
export function deviceDefinitions(tables: SQLiteTable[], kind: { localOnly?: boolean } = {}): TableDefinition[] {
  checkReserved(tables);
  checkDeclared(tables, kind);
  return tables.map((table) => {
    const { name } = getTableConfig(table);
    return {
      name,
      columns: Object.entries(getColumns(table)).map(([field, column]) => ({
        name: column.name,
        field,
        storage: storageTypeOf(name, column),
        notNull: column.notNull,
        default: defaultOf(column),
        boolean: column.columnType === 'SQLiteBoolean',
        dateRange: dateRangeOf(column),
        values: column.enumValues,
        length: lengthOf(name, column),
        json: column.columnType === 'SQLiteTextJson',
      })),
      key: keyColumns(table),
      indexes: declaredIndexes(table),
      foreignKeys: foreignKeysOf(table),
    };
  });
}
