import { is, SQL } from 'drizzle-orm';
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { foldCase, literal, quote, quoteAll, tableColumns } from '../sqlite/sql.ts';
import type { Storage } from '../sqlite/storage.ts';
import { checkCreatable, checkDeclared, checkParents, checkPrimaryKey } from './declared.ts';
import { keyColumns } from './keys.ts';
import { affinityOf, storageTypeOf } from './validation.ts';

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

/**
 * Formats a static column default value as a SQL literal, or undefined without one; SQL expressions, numbers that are not finite, and text
 * holding a NUL or a lone surrogate throw. A default of null is no default for every column, as SQLite stores both alike: mapped as a
 * value, it would become 0 for a boolean, the text null for JSON, and fail for a timestamp. So is one mapped to undefined, which holds no
 * value: written out, it would be the text undefined.
 */
export function defaultOf(column: SQLiteColumn) {
  if (!column.hasDefault || column.default === undefined || column.default === null) return undefined;
  if (is(column.default, SQL))
    throw new Error(`Default value for column ${column.name} is a SQL expression, which is not supported; use a static literal value`);
  const value: unknown = column.mapToDriverValue(column.default);
  if (value === null || value === undefined) return undefined;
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
export type Index = { name: string; columns: string[]; where?: string };

/** Prefix for bucket rule indexes created on the cloud. */
export const bucketIndexPrefix = (table: string) => `_syncline_bucket.${table}.`;

// Generates CREATE INDEX IF NOT EXISTS statements for a list of index definitions.
const createIndexes = (table: string, indexes: Index[]) =>
  indexes.map(
    (index) =>
      `CREATE INDEX IF NOT EXISTS ${quote(index.name)} ON ${quote(table)} (${index.columns.map(quote).join(', ')})${index.where === undefined ? '' : ` WHERE ${index.where}`}`,
  );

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

// Throws if a table or one of its `info` columns is stored under another case: names are case-insensitive, while Syncline records and
// compares them as given, so a table name differing only by case would fail to match its own table, and a column would be added again.
function checkCase(table: SQLiteTable, stored: string | undefined, info: Record<string, unknown>[]) {
  const { name, columns } = getTableConfig(table);
  if (stored !== undefined && stored !== name)
    throw new Error(`${name} is stored as ${stored}: table names ignore case, so declare the stored name or choose another`);
  for (const column of columns.map(({ name }) => name)) {
    const other = info.map(({ name }) => String(name)).find((name) => name !== column && foldCase(name) === foldCase(column));
    if (other)
      throw new Error(`${name}.${column} is stored as ${other}: column names ignore case, so declare the stored name or choose another`);
  }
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

// Throws if a key column of an existing synced table compares other than byte for byte: devices compare keys byte for byte, as Syncline
// creates their tables without a collation, so a cloud key comparing otherwise would hold as one row what devices hold as several. The key
// index keeps rows apart, and the column's own collation decides every other comparison: finding a row, a pull's key range and order. A
// sole INTEGER key is the rowid, with no index and nothing to collate.
// @see https://sqlite.org/datatype3.html#collation
// @see https://sqlite.org/pragma.html#pragma_index_xinfo
function checkKeyCollation(query: (sql: string) => Record<string, unknown>[], table: SQLiteTable) {
  const { name, columns } = getTableConfig(table);
  const [index] = query(`PRAGMA index_list(${quote(name)})`).filter(({ origin }) => origin === 'pk');
  for (const { name: column, coll, key } of index ? query(`PRAGMA index_xinfo(${quote(String(index.name))})`) : [])
    if (key === 1 && String(coll).toUpperCase() !== 'BINARY')
      throw new Error(
        `Key column ${name}.${String(column)} of a synced table compares by ${String(coll)}: devices compare keys byte for byte, so declare it in a new table without COLLATE`,
      );
  const key = keyColumns(table);
  for (const column of columns.filter((column) => key.includes(column.name) && storageTypeOf(name, column) === 'text'))
    if (Number(query(collated(name, column.name))[0]?.n) > 0)
      throw new Error(
        `Key column ${name}.${column.name} of a synced table is declared with a COLLATE other than BINARY: devices compare keys byte for byte, so declare it in a new table without COLLATE`,
      );
}

// Counts, reading no row of `table`, whether `column` compares 'a' equal to 'A' or to 'a ', as the built-in collations other than BINARY
// (NOCASE, RTRIM) do: a compound SELECT's column takes the collation of its first SELECT's, here the table column's, which no PRAGMA
// reports (tests hold it on workerd's and the device's SQLite). Text keys only: numbers compare alike under every collation.
// @see https://github.com/sqlite/sqlite/blob/version-3.51.0/src/select.c (sqlite3SubqueryColumnTypes; substExpr keeps the collation in a
// condition pushed into each SELECT)
const collated = (table: string, column: string) =>
  `SELECT count(*) AS n FROM (SELECT ${quote(column)} AS k FROM ${quote(table)} WHERE 0 UNION ALL SELECT 'a') WHERE k IN ('A', 'a ')`;

// Throws if a declared column is a generated column in the existing table: `PRAGMA table_info`, which columns are read by, leaves generated
// columns out, so it would be added again, which SQLite refuses as a duplicate column name. Syncline uses declared columns only,
// so an undeclared generated column is kept. Durable Object SQL authorizes `PRAGMA table_xinfo` on any table but its own internal ones.
// @see https://sqlite.org/pragma.html#pragma_table_xinfo (hidden 2 is a VIRTUAL generated column, 3 a STORED one)
// @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/util/sqlite.c%2B%2B#L1319-L1327
function checkGenerated(query: (sql: string) => Record<string, unknown>[], table: SQLiteTable) {
  const { name, columns } = getTableConfig(table);
  const generated = new Set(
    query(`PRAGMA table_xinfo(${quote(name)})`)
      .filter(({ hidden }) => hidden === 2 || hidden === 3)
      .map((column) => foldCase(String(column.name))),
  );
  for (const column of columns.filter((column) => generated.has(foldCase(column.name))))
    throw new Error(
      `Column ${name}.${column.name} is a generated column in the existing table, which Syncline adds as a stored one: drop it from the table, or declare the table without it`,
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
    (declared ? getTableConfig(declared).columns : []).filter((column) => column.notNull).map((column) => column.name),
  );
  for (const column of columns.filter(({ name: column }) => !existing.has(column))) {
    const value = defaultOf(column);
    if ((column.notNull || nonNull.has(column.name)) && value === undefined)
      throw new Error(
        `Column ${name}.${column.name} is NOT NULL without a static default value; existing tables cannot add non-null columns without defaults, make it nullable in the schema or provide a static default`,
      );
    query(`ALTER TABLE ${quote(name)} ADD COLUMN ${columnOf(name, column, synced)}`);
  }
}

// Defines a table in SQLite, creating it or adding its new columns; returns true if created. `declared` is the synced table it stores, if
// any; `stored` holds each stored table and view under its name ignoring case, read once as a lookup bills every row of sqlite_schema.
function defineTable(
  query: (sql: string) => Record<string, unknown>[],
  table: SQLiteTable,
  declared: SQLiteTable | undefined,
  synced: Synced,
  stored: Map<string, string>,
) {
  const { name } = getTableConfig(table);
  const info = tableColumns(query, name);
  const existing = new Set(info.map((column) => String(column.name)));
  if (existing.size === 0) {
    query(createTable(table, synced));
    stored.set(foldCase(name), name);
    return true;
  }
  checkCase(table, stored.get(foldCase(name)), info);
  checkGenerated(query, table);
  checkKey(table, info);
  if (declared) checkKeyCollation(query, table);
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

/** Throws if a table name starts with the prefix of internal tables, in any case, as SQLite matches table names ignoring it. */
export function checkReserved(tables: SQLiteTable[]) {
  for (const { name } of tables.map(getTableConfig))
    if (/^_syncline_/i.test(name))
      throw new Error(`Table name ${name}: names starting with _syncline_, in any case, are reserved for internal tables`);
}

/**
 * Initializes cloud tables and returns deferred index creation statements for background upkeep.
 * Creates WITHOUT ROWID tables, adds missing columns, and creates foreign key and bucket indexes; `bucketIndexes` gets each table once it
 * exists, with the names of the indexes already built. `checked` runs once the declarations passed their checks, before any write.
 */
export function defineTables(
  storage: Storage,
  tables: SQLiteTable[],
  syncedTables: SQLiteTable[] = tables,
  bucketIndexes?: (table: string, built: ReadonlySet<string>) => Index[],
  checked?: () => void,
) {
  checkReserved(tables);
  checkDeclared(syncedTables);
  checkParents(syncedTables);
  for (const table of tables) {
    checkPrimaryKey(table, 'cloud tables are WITHOUT ROWID and require a primary key');
    checkCreatable(table);
  }
  checked?.();
  const synced: Synced = new Map(
    syncedTables.map((table) => [getTableConfig(table).name, new Set(getTableConfig(table).columns.map(({ name }) => name))]),
  );
  const schema = new Map(syncedTables.map((table) => [getTableConfig(table).name, table]));
  const query = (sql: string) => storage.sql.exec(sql).toArray();
  const schemaRows = query('SELECT type, name FROM sqlite_schema').map(({ type, name }) => [String(type), String(name)] as const);
  const indexes = new Set(schemaRows.flatMap(([type, name]) => (type === 'index' ? [name] : [])));
  const stored = new Map(schemaRows.flatMap(([type, name]) => (type === 'table' || type === 'view' ? [[foldCase(name), name]] : [])));
  const deferred: string[] = [];
  storage.transactionSync(() => {
    for (const table of tables) {
      const declared = schema.get(getTableConfig(table).name);
      const created = defineTable(query, table, declared, synced, stored);
      const missing = cloudIndexesOf(table, declared, indexes, bucketIndexes);
      if (created) for (const sql of missing) query(sql);
      else deferred.push(...missing);
    }
  });
  return deferred;
}
