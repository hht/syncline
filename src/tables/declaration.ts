import { getColumnTable, is } from 'drizzle-orm';
import { getTableConfig, SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Change } from '../protocol/messages.ts';
import { isRecord } from '../protocol/parse.ts';
import { foldCase } from '../sqlite/sql.ts';
import { longFingerprintOf } from './fingerprint.ts';
import { keyColumns } from './keys.ts';
import { storageTypeOf } from './validation.ts';

/**
 * Schema declaration and wire representation for synced tables; the device core judges compatibility against them.
 * Tables and columns used by devices must exist in the cloud sync schema with matching types, primary keys, and foreign keys.
 * Columns nullable on the device cannot be declared non-null on the cloud.
 * Additional cloud tables or columns are stored locally in _extra or _syncline_unknown.
 * Retired tables or columns cannot re-enter sync.
 * Connection URLs carry a short schema fingerprint in headers or subprotocols.
 * Schema mismatches close WebSockets with schemaMismatch, directing the device to pull over HTTP;
 * HTTP pulls return schemaConflict with the full cloud schema for the client handshake.
 * Compatible schemas adopt the cloud fingerprint; retired references prompt app updates; ahead schemas retry with backoff.
 * Read-only tables are omitted from declaration fingerprints and enforced on the server.
 * @see https://zero.rocicorp.dev/docs/schema
 * @see https://protobuf.dev/programming-guides/proto3/#reserved
 * @see https://developers.cloudflare.com/workers/platform/limits/
 */

export const schemaPrefix = 'schema.';
export const schemaHeader = 'Syncline-Schema';
export const schemaMismatch = 4003;
export const schemaConflict = 412;

// Table schema: column types (with ! for NOT NULL), primary key columns, and sorted foreign key references.
type TableShape = { columns: Record<string, string>; key: string[]; references: string[] };

/** Returns the tables of a schema option, a record such as a module namespace object; throws naming the option for any other value. */
export const tablesOf = (schema: unknown, option: string) =>
  tableList(isRecord(schema) ? Object.values(schema) : undefined, option, 'a record');

/** Returns a list option of Drizzle SQLite tables, such as readOnly; throws naming the option for any other value. */
export function tableList(list: unknown, option: string, shape = 'an array') {
  if (!(Array.isArray(list) && list.every((table) => is(table, SQLiteTable))))
    throw new TypeError(`${option} must be ${shape} of Drizzle SQLite tables`);
  return list as SQLiteTable[];
}

/**
 * Returns the retired option: names of tables and of columns ("table.column") as tables declare them; throws for any other value, and, in
 * any case, as SQLite matches names, for a table of Syncline (_syncline_), of the Durable Object (_cf_), or of SQLite (sqlite_), or the
 * device's _extra column, which retiring would drop: the space's own state, or rows of the device.
 */
export function retiredOf(retired: unknown) {
  if (!(Array.isArray(retired) && retired.every((name) => typeof name === 'string' && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(name))))
    throw new TypeError('retired must be an array of table and column names ("table" or "table.column")');
  const internal = retired.find((name: string) => /^(_syncline_|_cf_|sqlite_)|\._extra$/i.test(name));
  if (internal !== undefined)
    throw new TypeError(
      `retired name ${internal}: tables starting with _syncline_, _cf_, or sqlite_ and the _extra column cannot be retired`,
    );
  return retired as string[];
}

/** Synced schema declaration mapping table names to shapes. */
export type Declaration = Record<string, TableShape>;
/** Incompatibility result: retired references require app updates; ahead references wait for cloud deployment. */
export type Incompatibility = { kind: 'retired' | 'ahead'; names: string[] };

/** Schema incompatibility error thrown by the client handshake. */
export class SchemaMismatch extends Error {
  readonly kind: Incompatibility['kind'];
  readonly names: string[];

  constructor({ kind, names }: Incompatibility) {
    super(
      kind === 'retired'
        ? `Schema references retired tables or columns (${names.join(', ')}); update the application`
        : `Schema references undeployed or mismatched tables or columns (${names.join(', ')}); wait for cloud deployment to complete`,
    );
    this.kind = kind;
    this.names = names;
  }
}

/**
 * Computes a deterministic hash fingerprint of a schema declaration.
 * Tables, columns, and foreign keys are sorted canonically so declarations match regardless of definition order.
 * Retired names are excluded from the hash so additions do not trigger unnecessary round-trips.
 */
export function schemaFingerprint(declaration: Declaration) {
  // Sorts by UTF-16 code units; names are object keys, so no two are equal.
  const tables = Object.entries(declaration)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, { columns, key, references }]) => [name, Object.entries(columns).sort(([a], [b]) => (a < b ? -1 : 1)), key, references]);
  return longFingerprintOf(JSON.stringify(tables));
}

/** Validates that declared tables and columns do not include retired names (ignoring case, as SQLite names do), throwing if revived. */
export function refuseRetired(tables: SQLiteTable[], retired: ReadonlySet<string>) {
  const folded = new Set([...retired].map(foldCase));
  const revived = tables.flatMap((table) => {
    const { name, columns } = getTableConfig(table);
    return [name, ...columns.map((column) => `${name}.${column.name}`)].filter((path) => folded.has(foldCase(path)));
  });
  if (revived.length > 0)
    throw new Error(
      `Synced schema includes retired tables or columns (${revived.join(', ')}); choose a different name, or, rolling back past the release that retired them, roll forward instead`,
    );
}

/**
 * Resolves read-only table names, verifying that each table is declared in synced tables
 * and does not reference writable parent tables to avoid cascade delete anomalies.
 */
export function readOnlyOf(tables: SQLiteTable[], readOnly: SQLiteTable[]): ReadonlySet<string> {
  const names = new Set(readOnly.map((table) => getTableConfig(table).name));
  // Foreign keys are resolved against declared sync tables.
  const synced = new Map(tables.map((table) => [getTableConfig(table).name, table]));
  const strays = [...names].filter((name) => !synced.has(name));
  if (strays.length > 0) throw new Error(`Read-only table is not in synced tables: ${strays.join(', ')}; include it in schema tables`);
  const writable = [...names].flatMap((name) => {
    const { foreignKeys } = getTableConfig(synced.get(name) as SQLiteTable);
    return foreignKeys
      .map((foreignKey) => getTableConfig(foreignKey.reference().foreignTable).name)
      .filter((parent) => !names.has(parent))
      .map((parent) => `${name} > ${parent}`);
  });
  if (writable.length > 0)
    throw new Error(`Read-only table references writable table (${writable.join(', ')}); mark parent table readOnly as well`);
  return names;
}

/**
 * Returns the atomic option as column groups to upload together: each group at least two Drizzle columns of one synced, writable
 * table, none in its primary key, none in two groups or twice in one; throws naming the rule a group breaks. Groups sharing a column
 * are refused rather than kept: a write to one would upload the shared column's value past a concurrent write to the other, so only
 * their union stays whole.
 */
export function atomicOf(tables: SQLiteTable[], readOnly: ReadonlySet<string>, atomic: unknown) {
  // Array.from turns holes into undefined, which every() and flat() would otherwise skip
  const groups = Array.isArray(atomic) ? Array.from(atomic, (group) => (Array.isArray(group) ? Array.from(group) : group)) : atomic;
  if (!(Array.isArray(groups) && groups.every((group) => Array.isArray(group) && group.every((column) => is(column, SQLiteColumn)))))
    throw new TypeError('atomic must be an array of arrays of Drizzle SQLite columns');
  const columns = (groups as SQLiteColumn[][]).flat();
  const repeated = columns.find((column, index) => columns.indexOf(column) !== index);
  if (repeated)
    throw new Error(`Column ${qualified(repeated)} is in two atomic groups, or twice in one; merge groups sharing a column into one`);
  return (groups as SQLiteColumn[][]).map((group) => atomicGroup(tables, readOnly, group));
}

const qualified = (column: SQLiteColumn) => `${getTableConfig(getColumnTable<SQLiteTable>(column)).name}.${column.name}`;

/** Returns one atomic group by table and column names, throwing naming the rule it breaks. */
function atomicGroup(tables: SQLiteTable[], readOnly: ReadonlySet<string>, group: SQLiteColumn[]) {
  const [first] = group;
  if (!first || group.length < 2) throw new Error('An atomic group must hold at least two columns');
  const table = getColumnTable<SQLiteTable>(first);
  const name = getTableConfig(table).name;
  if (group.some((column) => getColumnTable(column) !== table))
    throw new Error(`Atomic group holds columns of several tables: ${group.map(qualified).join(', ')}`);
  if (!tables.includes(table)) throw new Error(`Atomic group's table is not in synced tables: ${name}; include it in schema tables`);
  if (readOnly.has(name)) throw new Error(`Atomic group's table is read-only, so local writes never change it: ${name}`);
  const key = keyColumns(table);
  const keyed = group.find((column) => key.includes(column.name));
  if (keyed) throw new Error(`Atomic group holds a primary key column, which never changes: ${name}.${keyed.name}`);
  return { table: name, columns: group.map((column) => column.name) };
}

/** Finds the first read-only table touched by a list of changes, returning undefined if none match. */
export const readOnlyIn = (changes: Change[], readOnly: ReadonlySet<string>) => changes.find(({ table }) => readOnly.has(table))?.table;

// Formats a column storage type with optional non-null suffix (!).
const columnShape = (type: string, required: boolean) => `${type}${required ? '!' : ''}`;

/** Extracts a canonical schema declaration from Drizzle table definitions. */
export function declare(tables: SQLiteTable[]): Declaration {
  return Object.fromEntries(
    tables.map((table) => {
      const { name, columns, foreignKeys } = getTableConfig(table);
      const references = foreignKeys.map((foreignKey) => {
        const { columns: from, foreignTable, foreignColumns } = foreignKey.reference();
        return `${from.map((column) => column.name).join(',')}>${getTableConfig(foreignTable).name}.${foreignColumns.map((column) => column.name).join(',')}`;
      });
      return [
        name,
        {
          columns: Object.fromEntries(columns.map((column) => [column.name, columnShape(storageTypeOf(name, column), column.notNull)])),
          key: keyColumns(table),
          references: references.sort(),
        },
      ];
    }),
  );
}

/**
 * Filters out changes targeting retired tables or columns when applying cloud pushes.
 * Patches reduced to only primary keys are omitted entirely. Names match ignoring ASCII case: a device spells a name as it stored it,
 * which a retired name the space never stored, or has dropped, cannot be resolved to.
 */
export function withoutRetired(
  changes: Change[],
  retired: ReadonlySet<string>,
  declaration: Declaration,
  onDropped?: (names: string[]) => void,
) {
  const folded = new Set([...retired].map(foldCase));
  const dropped = new Set<string>();
  const kept = changes.flatMap((change): Change[] => {
    if (folded.has(foldCase(change.table))) {
      dropped.add(change.table);
      return [];
    }
    if (change.op === 'del') return [change];
    const row = Object.fromEntries(
      Object.entries(change.row).filter(([column]) => {
        const gone = folded.has(foldCase(`${change.table}.${column}`));
        if (gone) dropped.add(`${change.table}.${column}`);
        return !gone;
      }),
    );
    const key = declaration[change.table]?.key ?? [];
    if (change.op === 'patch' && Object.keys(row).every((column) => key.includes(column))) return [];
    return [{ ...change, row }];
  });
  if (dropped.size > 0) onDropped?.([...dropped]);
  return kept;
}

/** Splits a retired name into table and optional column name. */
export function tableAndColumn(name: string): [string, string | undefined] {
  const at = name.indexOf('.');
  return at < 0 ? [name, undefined] : [name.slice(0, at), name.slice(at + 1)];
}
