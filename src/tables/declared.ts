import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { tableNameChars } from '../protocol/limits.ts';
import { foldCase } from '../sqlite/sql.ts';
import { keyColumns } from './keys.ts';
import { affinityOf, checkDefault, storageTypeOf } from './validation.ts';

// Which table declarations Syncline accepts: names, primary keys, storage types, and foreign keys, checked before any table is created.
// What it must not know: which values a row may hold.

/**
 * Throws unless every foreign key column of a table has the storage type of the column it references.
 * SQLite converts one side of a comparison to the type of the other side's column: the reference check turns a text column's value
 * into a number to find a number key ('05' finds 5), and the cascade turns that key into text to find the row ('5' misses '05'), which
 * it leaves behind. Durable Object SQL also binds every number as a real, so the cloud looks for the text key '5.0' where a device
 * looks for '5'.
 * @see https://sqlite.org/datatype3.html#type_conversions_prior_to_comparison
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/sql.h#L29
 */
function checkReferences(table: SQLiteTable) {
  const { name, foreignKeys } = getTableConfig(table);
  for (const foreignKey of foreignKeys) {
    const { columns, foreignColumns, foreignTable } = foreignKey.reference();
    const parent = getTableConfig(foreignTable).name;
    for (const [index, column] of columns.entries()) {
      const to = foreignColumns[index] as SQLiteColumn;
      const storage = storageTypeOf(name, column);
      // A local-only table may reference a table Syncline never stores, whose column can have a type Syncline does not support.
      const referenced = affinityOf(to.getSQLType()) ?? to.getSQLType();
      if (storage !== referenced)
        throw new Error(
          `Foreign key ${name}.${column.name} (${storage}) references ${parent}.${to.name} (${referenced}); a foreign key column must have the storage type of the column it references`,
        );
    }
  }
}

/**
 * Throws unless every foreign key of the synced tables of a space references the primary key of one of them: offline devices cannot keep
 * any other column unique, so a row referencing one by value would have no single parent, and a parent outside the space is missing on
 * the other side, so every write would lack its parent. Checked before any table is created: a column added for a refused reference
 * would refuse the corrected declaration as a changed storage type.
 */
export function checkParents(tables: SQLiteTable[]) {
  const keys = new Map(tables.map((table) => [getTableConfig(table).name, keyColumns(table)]));
  for (const table of tables)
    for (const reference of getTableConfig(table).foreignKeys.map((foreignKey) => foreignKey.reference())) {
      const from = `${getTableConfig(table).name}.${reference.columns.map(({ name }) => name).join(',')}`;
      const parent = getTableConfig(reference.foreignTable).name;
      const to = reference.foreignColumns.map(({ name }) => name);
      const key = keys.get(parent);
      if (!key)
        throw new Error(
          `Foreign key ${from} references ${parent}, which is not a synced table in this space; foreign keys must target synced tables in the same space`,
        );
      if (to.length !== key.length || !key.every((column) => to.includes(column)))
        throw new Error(
          `Foreign key ${from} references ${parent}.${to.join(',')}, which is not its primary key; foreign keys must reference the parent table's primary key`,
        );
    }
}

// Throws for a key SQLite counts up, which each device does on its own.
// @see https://sqlite.org/autoinc.html
function checkCounted(table: string, column: SQLiteColumn) {
  if ('autoIncrement' in column && column.autoIncrement === true)
    throw new Error(
      `Column ${table}.${column.name} is autoIncrement: devices would give different rows the same key; give each row a key no other device produces, such as a UUID`,
    );
}

/**
 * Validates declared schema tables before database initialization.
 * Verifies identifier naming rules, table names unique ignoring case, primary key presence, storage
 * affinities, and that foreign key columns are stored as the columns they reference.
 * Tables are synced tables, which must not use autoIncrement nor a default their own rules refuse, unless `localOnly` says they stay on the device.
 * @see https://sqlite.org/json1.html#path_arguments
 * @see https://tc39.es/ecma262/#sec-ordinaryownpropertykeys
 * @see https://sqlite.org/sessionintro.html
 */
export function checkDeclared(tables: SQLiteTable[], { localOnly = false } = {}) {
  const seen = new Map<string, string>();
  for (const table of tables) {
    const { name, columns } = getTableConfig(table);
    checkName(name);
    if (name.length > tableNameChars) throw new Error(`Table name ${name}: names hold at most ${tableNameChars} characters`);
    const same = seen.get(foldCase(name));
    if (same !== undefined) throw new Error(`Table names ${same} and ${name} differ only by case; table names ignore case, as in SQLite`);
    seen.set(foldCase(name), name);
    checkPrimaryKey(table, 'synced and local-only tables must declare a primary key');
    for (const column of columns) {
      checkColumnName(name, column.name);
      storageTypeOf(name, column);
      if (!localOnly) {
        checkCounted(name, column);
        checkDefault(name, column);
      }
    }
    checkReferences(table);
  }
}

/**
 * Throws unless a table declares a primary key listing each column once: SQLite keeps a column listed twice once, so the stored key
 * would never match the declared one again. `rule` says why a key is required.
 */
export function checkPrimaryKey(table: SQLiteTable, rule: string) {
  const { name } = getTableConfig(table);
  const key = keyColumns(table);
  if (key.length === 0) throw new Error(`Table ${name} has no primary key; ${rule}`);
  const repeated = key.find((column, index) => key.indexOf(column) !== index);
  if (repeated !== undefined)
    throw new Error(`Table ${name} lists primary key column ${repeated} more than once; list each key column once`);
}

// Validates that an identifier contains only ASCII alphanumeric characters and underscores and is not an Object prototype property.
function checkName(name: string, label = name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${label}: names must be alphanumeric and start with a letter`);
  if (name in Object.prototype) throw new Error(`${label}: names cannot use Object prototype property names`);
}

function checkColumnName(table: string, column: string) {
  checkName(column, `${table}.${column}`);
  // In any case: SQLite matches column names ignoring it.
  if (/^_extra$/i.test(column))
    throw new Error(`Column name ${table}.${column}: column name is reserved for storing unrecognized cloud columns on devices`);
}
