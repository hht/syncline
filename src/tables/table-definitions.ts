import { getColumns, is, SQL } from 'drizzle-orm';
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { literal, quote, quoteAll, tableColumns } from '../sqlite/sql.ts';
import type { Storage } from '../sqlite/storage.ts';
import { checkDeclared, checkPrimaryKey } from './declared.ts';
import { keyColumns } from './keys.ts';
import { affinityOf, dateRangeOf, lengthOf, storageTypeOf } from './validation.ts';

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
export const tableName = (table: SQLiteTable) => getTableConfig(table).name;

/**
 * SQLite data types permitted in STRICT tables.
 * @see https://sqlite.org/stricttables.html
 */
const strictTypes = new Set(['int', 'integer', 'real', 'text', 'blob', 'any']);

/** Formats a static column default value as a SQL literal, or undefined without one; SQL expression defaults throw. */
export function defaultOf(column: SQLiteColumn) {
  if (!column.hasDefault || column.default === undefined) return undefined;
  if (is(column.default, SQL))
    throw new Error(`Default value for column ${column.name} is a SQL expression, which is not supported; use a static literal value`);
  const value: unknown = column.mapToDriverValue(column.default);
  if (value === null) return 'NULL';
  if (typeof value === 'bigint') return String(value);
  // NaN and the infinities would print as words, which SQLite reads as a string or cannot parse.
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Default value for column ${column.name} must be a finite number: ${value}`);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (value instanceof Uint8Array) return `X'${Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')}'`;
  const text = String(value);
  // A NUL ends the statement's text, and a lone surrogate cannot be stored and read back.
  if (text.includes('\0') || !text.isWellFormed())
    throw new Error(`Default value for column ${column.name} must be text without a NUL or a lone surrogate`);
  return literal(text);
}

// Synced columns mapping table names to column names.
type Synced = Map<string, Set<string>>;

// Resolves column SQL storage type, using normalized types for synced columns and declared types for cloud-only columns.
const typeOf = (table: string, column: SQLiteColumn, synced: Synced) =>
  synced.get(table)?.has(column.name) ? storageTypeOf(table, column).toUpperCase() : column.getSQLType();

function columnOf(table: string, column: SQLiteColumn, synced: Synced) {
  const value = defaultOf(column);
  return `${quote(column.name)} ${typeOf(table, column, synced)}${value === undefined ? '' : ` DEFAULT ${value}`}`;
}

function createTable(table: SQLiteTable, synced: Synced) {
  const { name, columns } = getTableConfig(table);
  const key = keyColumns(table);
  const strict = columns.every((column) => strictTypes.has(typeOf(name, column, synced).toLowerCase()));
  const options = [...(strict ? ['STRICT'] : []), 'WITHOUT ROWID'];
  const definitions = [...columns.map((column) => columnOf(name, column, synced)), `PRIMARY KEY (${quoteAll(key)})`];
  return `CREATE TABLE ${quote(name)} (${definitions.join(', ')}) ${options.join(', ')}`;
}

// Index configuration with optional WHERE filter clause.
type Index = { name: string; columns: string[]; where?: string };

/** Prefix for bucket rule indexes created on the cloud. */
export const bucketIndexPrefix = (table: string) => `_syncline_bucket.${table}.`;

// Generates CREATE INDEX IF NOT EXISTS statements for a list of index definitions.
const createIndexes = (table: string, indexes: Index[]) =>
  indexes.map(
    (index) =>
      `CREATE INDEX IF NOT EXISTS ${quote(index.name)} ON ${quote(table)} (${index.columns.map(quote).join(', ')})${index.where === undefined ? '' : ` WHERE ${index.where}`}`,
  );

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

// Resolves required foreign key indexes and bucket rule indexes for a cloud table, returning creations and deletions. Foreign keys are
// those of the table and of `declared`, the synced table it replaces: cascades follow the schema, whether or not the cloud table declares
// its references again.
function cloudIndexesOf(
  table: SQLiteTable,
  declared: SQLiteTable | undefined,
  existing: Set<string>,
  bucketIndexes: ((table: string, built: ReadonlySet<string>) => Index[]) | undefined,
) {
  const { name, foreignKeys } = getTableConfig(table);
  const key = keyColumns(table);
  const parents = new Map<string, Index>();
  for (const foreignKey of [...foreignKeys, ...(declared ? getTableConfig(declared).foreignKeys : [])]) {
    const columns = foreignKey.reference().columns.map((column) => column.name);
    const index = `${name}.${columns.join('.')}`;
    if (!columns.every((column, position) => key[position] === column)) parents.set(index, { name: index, columns });
  }
  const ruled = bucketIndexes?.(name, existing) ?? [];
  const wanted = new Set(ruled.map((index) => index.name));
  const stale = [...existing].filter((index) => index.startsWith(bucketIndexPrefix(name)) && !wanted.has(index));
  return [
    ...createIndexes(
      name,
      [...parents.values(), ...ruled].filter((index) => !existing.has(index.name)),
    ),
    ...stale.map((index) => `DROP INDEX IF EXISTS ${quote(index)}`),
  ];
}

// Throws if table `name` is stored under another case: table names are case-insensitive, while Syncline records and compares them as
// given, so a name differing only by case would fail to match its own table.
function checkCase(query: (sql: string) => Record<string, unknown>[], name: string) {
  const [stored] = query(`SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name = ${literal(name)} COLLATE NOCASE`);
  if (stored && stored.name !== name)
    throw new Error(`${name} is stored as ${String(stored.name)}: table names ignore case, so declare the stored name or choose another`);
}

// Verifies that existing database primary keys match the declared primary keys.
function checkKey(table: SQLiteTable, info: Record<string, unknown>[]) {
  const key = info
    .filter((column) => Number(column.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((column) => String(column.name));
  const declared = keyColumns(table);
  if (key.join() !== declared.join())
    throw new Error(
      `Primary key changed on table ${getTableConfig(table).name} (database has ${key.join(', ')}, schema declares ${declared.join(', ')}); primary keys cannot be modified: when the columns are the same, list them in primaryKey() in the stored order, otherwise define a new table`,
    );
}

// Verifies that existing column types match declared types, comparing by storage affinity for synced columns.
function checkTypes(table: SQLiteTable, info: Record<string, unknown>[], synced: Synced) {
  const stored = new Map(info.map((column) => [String(column.name), String(column.type).toLowerCase()]));
  const { name, columns } = getTableConfig(table);
  for (const column of columns) {
    const type = stored.get(column.name);
    const syncable = synced.get(name)?.has(column.name);
    const same = syncable
      ? type !== undefined && affinityOf(type) === storageTypeOf(name, column)
      : type === column.getSQLType().toLowerCase();
    if (type !== undefined && !same)
      throw new Error(`Table ${name}.${column.name} type mismatch (${type} vs ${column.getSQLType()}): cannot change type`);
  }
}

// Adds missing columns to an existing table; non-null additions require a static default. A column is non-null when the table or the
// synced table it stores (`declared`) says so: a cloud table may leave NOT NULL out, which storage does not hold, but the stored rows
// must still get a value for the schema's column.
// @see https://sqlite.org/lang_altertable.html#altertabaddcol
function addColumns(
  query: (sql: string) => unknown,
  table: SQLiteTable,
  declared: SQLiteTable | undefined,
  existing: Set<string>,
  synced: Synced,
) {
  const { name, columns } = getTableConfig(table);
  const nonNull = new Set(
    declared
      ? getTableConfig(declared)
          .columns.filter((column) => column.notNull)
          .map((column) => column.name)
      : [],
  );
  for (const column of columns.filter(({ name: column }) => !existing.has(column))) {
    if ((column.notNull || nonNull.has(column.name)) && (column.default === undefined || column.mapToDriverValue(column.default) === null))
      throw new Error(
        `Column ${name}.${column.name} is NOT NULL without a static default value; existing tables cannot add non-null columns without defaults, make it nullable in the schema or provide a static default`,
      );
    query(`ALTER TABLE ${quote(name)} ADD COLUMN ${columnOf(name, column, synced)}`);
  }
}

// Defines a table in SQLite, creating it if missing or adding new columns if existing; returns true if created. `declared` is the synced
// table it stores, if any.
function defineTable(
  query: (sql: string) => Record<string, unknown>[],
  table: SQLiteTable,
  declared: SQLiteTable | undefined,
  synced: Synced,
) {
  const info = tableColumns(query, getTableConfig(table).name);
  const existing = new Set(info.map((column) => String(column.name)));
  if (existing.size === 0) {
    query(createTable(table, synced));
    return true;
  }
  checkCase(query, getTableConfig(table).name);
  checkKey(table, info);
  checkTypes(table, info, synced);
  addColumns(query, table, declared, existing, synced);
  return false;
}

/** Returns foreign key references defined on a Drizzle table. */
export const foreignKeysOf = (table: SQLiteTable) =>
  getTableConfig(table).foreignKeys.map((foreignKey) => {
    const { columns, foreignColumns, foreignTable } = foreignKey.reference();
    return {
      columns: columns.map((column) => column.name),
      parent: tableName(foreignTable),
      to: foreignColumns.map((column) => column.name),
    };
  });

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

/** Throws if a table name starts with the prefix of internal tables, in any case, as SQLite matches table names ignoring it. */
function checkReserved(tables: SQLiteTable[]) {
  for (const { name } of tables.map(getTableConfig))
    if (/^_syncline_/i.test(name))
      throw new Error(`Table name ${name}: names starting with _syncline_, in any case, are reserved for internal tables`);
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

/**
 * Initializes cloud tables and returns deferred index creation statements for background upkeep.
 * Creates WITHOUT ROWID tables, adds missing columns, and creates foreign key and bucket indexes; `bucketIndexes` gets each table once it
 * exists, with the names of the indexes already built.
 */
export function defineTables(
  storage: Storage,
  tables: SQLiteTable[],
  syncedTables: SQLiteTable[] = tables,
  bucketIndexes?: (table: string, built: ReadonlySet<string>) => Index[],
) {
  checkReserved(tables);
  checkDeclared(syncedTables);
  for (const table of tables) checkPrimaryKey(table, 'cloud tables are WITHOUT ROWID and require a primary key');
  const synced: Synced = new Map(
    syncedTables.map((table) => [getTableConfig(table).name, new Set(getTableConfig(table).columns.map(({ name }) => name))]),
  );
  const schema = new Map(syncedTables.map((table) => [getTableConfig(table).name, table]));
  const query = (sql: string) => storage.sql.exec(sql).toArray();
  const indexes = new Set(query("SELECT name FROM sqlite_schema WHERE type = 'index'").map(({ name }) => String(name)));
  const deferred: string[] = [];
  storage.transactionSync(() => {
    for (const table of tables) {
      const declared = schema.get(getTableConfig(table).name);
      const created = defineTable(query, table, declared, synced);
      const missing = cloudIndexesOf(table, declared, indexes, bucketIndexes);
      if (created) for (const sql of missing) query(sql);
      else deferred.push(...missing);
    }
  });
  return deferred;
}
