import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { tableNameChars } from '../protocol/limits.ts';
import { foldCase } from '../sqlite/sql.ts';
import { keyColumns } from './keys.ts';
import { affinityOf, checkDefault, storageTypeOf } from './validation.ts';

// Which table declarations Syncline accepts: names, primary keys, storage types, foreign keys, and nothing Syncline would not create or
// sync would not carry out, checked before any table is created.
// What it must not know: which values a row may hold.

/**
 * Throws unless every foreign key lists each of its columns once, one for each column it references, and each has the storage type of
 * the column it references. SQLite refuses another number of columns, and cascades pair columns by position: a column listed twice
 * would match one parent column's value against both, deleting rows that reference another parent.
 * SQLite converts one side of a comparison to the type of the other side's column: the reference check turns a text column's value
 * into a number to find a number key ('05' finds 5), and the cascade turns that key into text to find the row ('5' misses '05'), which
 * it leaves behind. Durable Object SQL also binds every number as a real, so the cloud looks for the text key '5.0' where a device
 * looks for '5'.
 * @see https://sqlite.org/foreignkeys.html#fk_indexes
 * @see https://sqlite.org/datatype3.html#type_conversions_prior_to_comparison
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/sql.h#L29
 */
function checkReferences(table: SQLiteTable) {
  const { name, foreignKeys } = getTableConfig(table);
  for (const foreignKey of foreignKeys) {
    const { columns, foreignColumns, foreignTable } = foreignKey.reference();
    const parent = getTableConfig(foreignTable).name;
    const from = `Foreign key ${name}.${columns.map((column) => column.name).join(',')}`;
    if (columns.length !== foreignColumns.length)
      throw new Error(
        `${from} lists ${columns.length} column${columns.length === 1 ? '' : 's'} for the ${foreignColumns.length} it references in ${parent}; list one column for each column it references`,
      );
    const twice = columns.find((column, index) => columns.findIndex(({ name: other }) => other === column.name) !== index);
    if (twice) throw new Error(`${from} lists column ${twice.name} twice; list each column once`);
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
 * Throws for what a table declares that Syncline does not create, so that it would silently not hold: a column type holding more than a
 * type name (a collation or a constraint), a generated column, a check, and a unique column, constraint, or index. Synced and local-only
 * columns are created with their storage type alone, cloud-only columns with their type, and no table with these constraints; a cloud
 * table gets no declared index.
 * @see https://sqlite.org/lang_createtable.html#column_definitions
 */
export function checkCreatable(table: SQLiteTable) {
  const { name, columns, checks, uniqueConstraints, indexes } = getTableConfig(table);
  for (const column of columns) {
    const type = column.getSQLType();
    // A type name is words, then up to two numbers in parentheses, none of the words opening a constraint or a collation; SQLite stores
    // anything else otherwise than written (quotes, comments, and outer spaces dropped), or reads it as more than a type. It also drops a
    // trailing `always` from a type of 16 characters or more, read as the start of GENERATED ALWAYS.
    // @see https://sqlite.org/syntax/type-name.html
    // @see https://github.com/sqlite/sqlite/blob/version-3.51.0/src/build.c (sqlite3AddColumn)
    if (
      /always$/i.test(type) ||
      !/^(?:[A-Za-z_]\w*(?: +[A-Za-z_]\w*)*(?: *\( *[+-]?\d+(?:\.\d+)? *(?:, *[+-]?\d+(?:\.\d+)? *)?\))?)?$/.test(type) ||
      /\b(?:CONSTRAINT|PRIMARY|NOT|NULL|UNIQUE|CHECK|DEFAULT|COLLATE|REFERENCES|GENERATED|AS)\b/i.test(type)
    )
      throw new Error(
        `Column ${name}.${column.name} is ${type}: Syncline creates the column with its type alone, so declare a type only, and compare with COLLATE in queries`,
      );
    if (column.generated)
      throw new Error(
        `Column ${name}.${column.name} is generated: Syncline creates it as a plain column, so compute its value in your writes or queries`,
      );
  }
  const [check] = checks;
  if (check) throw new Error(`Table ${name} declares check ${check.name}: Syncline creates tables without checks`);
  const key = keyColumns(table);
  // The key's own columns declared unique again, in any order, are unique as the key.
  const [unique] = [
    ...columns.filter((column) => column.isUnique).map((column) => [column.name]),
    ...uniqueConstraints.map((constraint) => constraint.columns.map((column) => column.name)),
    ...indexes
      .filter(({ config }) => config.unique)
      .map(({ config }) => config.columns.map((column) => ('name' in column ? column.name : 'an expression'))),
  ].filter((names) => !(new Set(names).size === key.length && names.every((column) => key.includes(column))));
  if (unique)
    throw new Error(`Table ${name} declares (${unique.join(', ')}) unique: Syncline creates tables with only the primary key unique`);
}

/**
 * Throws for a foreign key of a synced table declaring an action other than cascade: a deleted synced row deletes the synced rows
 * referencing it on both ends, and a key changed on a device is a deleted row and another, whatever the declaration says.
 */
function checkActions(table: SQLiteTable) {
  const { name, foreignKeys } = getTableConfig(table);
  for (const foreignKey of foreignKeys) {
    const columns = foreignKey.reference().columns.map((column) => column.name);
    for (const action of ['onDelete', 'onUpdate'] as const)
      if (foreignKey[action] !== undefined && foreignKey[action] !== 'cascade')
        throw new Error(
          `Foreign key ${name}.${columns.join(', ')} declares ${action} ${foreignKey[action]}: Syncline deletes the synced rows referencing a deleted row or a changed key, so leave ${action} out or declare cascade`,
        );
  }
}

/**
 * Throws for a key column of a synced table, or of the cloud table replacing one, taking `$onUpdate`: Drizzle sets it on every update and
 * upsert, so the key a server write records as its own, the one it was given, would not be the key stored, and devices would never
 * receive the row.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/dialect.ts (buildUpdateSet)
 */
export function checkUpdated(table: SQLiteTable) {
  const { name, columns } = getTableConfig(table);
  const key = keyColumns(table);
  for (const column of columns)
    if (key.includes(column.name) && column.onUpdateFn !== undefined)
      throw new Error(`Key column ${name}.${column.name} takes $onUpdate: a synced key identifies its row, so it cannot change on update`);
}

/** Throws, naming where they are declared, unless the tables have different names, ignoring case, as SQLite matches table names. */
export function checkDistinct(tables: SQLiteTable[], where = '') {
  const seen = new Map<string, string>();
  for (const { name } of tables.map(getTableConfig)) {
    const same = seen.get(foldCase(name));
    if (same === name) throw new Error(`Table ${name} is declared twice${where}`);
    if (same !== undefined)
      throw new Error(`Table names ${same} and ${name}${where} differ only by case; table names ignore case, as in SQLite`);
    seen.set(foldCase(name), name);
  }
}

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
export function checkDeclared(tables: SQLiteTable[], { localOnly = false } = {}) {
  checkDistinct(tables);
  for (const table of tables) {
    const { name, columns } = getTableConfig(table);
    checkName(name);
    if (name.length > tableNameChars) throw new Error(`Table name ${name}: names hold at most ${tableNameChars} characters`);
    checkPrimaryKey(table, 'synced and local-only tables must declare a primary key');
    for (const column of columns) {
      checkColumnName(name, column.name);
      storageTypeOf(name, column);
      if (!localOnly) {
        checkCounted(name, column);
        checkDefault(name, column);
      }
    }
    if (!localOnly) {
      checkUpdated(table);
      checkActions(table);
    }
    checkCreatable(table);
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
