import { getColumns } from 'drizzle-orm';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { writeKeyBytes } from '../protocol/limits.ts';
import type { Change, Value } from '../protocol/messages.ts';
import { among, quote, quoteAll, sizedBy, whereKey } from '../sqlite/sql.ts';
import { type Query, Reject } from '../sqlite/storage.ts';
import { checkParents } from './declared.ts';
import { keyBytesOf, keyColumns, keyOf, rowId } from './keys.ts';
import { foreignKeysOf, tableName } from './table-definitions.ts';
import { storageTypeOf } from './validation.ts';

/**
 * Applies local and remote row changes to the SQLite database.
 * Shared execution engine for cloud push intake and device rebase replay.
 * Applies column-level overwrites: put upserts the full row; patch updates, if the row exists, the specified columns whose values
 * differ from it, writing nothing when none does; del deletes by primary key.
 * Cascade deletes follow Drizzle foreign keys (matching SQLite ON DELETE CASCADE).
 * Foreign key violations reject mutations to prevent orphan rows.
 * @see https://docs.powersync.com/client-sdks/writing-data
 * @see https://sqlite.org/foreignkeys.html#fk_actions
 */

// Remaining mutation budget for row count and primary key bytes, and the first error thrown while reporting or cascading a row.
type Room = { rows: number; bytes: number; failed?: { error: unknown } };

/**
 * Row change notification callback receiving table, primary key, and optional bucket or metadata names.
 * Carries room budget tracking remaining rows and bytes, and the first reporting or cascading failure (see {@link checkReported}).
 */
export type Changed = ((table: string, key: Record<string, Value>, before?: string[]) => void) & {
  readonly room: Room;
  readonly maxRows: number;
};

/** Readback specification for returning extra columns during deletes and mapping them to before-metadata. */
export type Readback = { columns: (table: string) => string; before: (row: Record<string, Value>) => string[] };

const tooMany = (rows: number) =>
  `Mutation modified more than ${rows} rows or primary keys exceeded ${writeKeyBytes} bytes (including cascade deletes); split into smaller mutations`;

/**
 * Wraps a changed callback with budget enforcement, tracking remaining row and byte quotas.
 * Throws Reject when row counts exceed writeRows or primary keys exceed writeKeyBytes, and records the first error thrown.
 */
export function limitRows(rows: number, changed: (table: string, key: Record<string, Value>, before?: string[]) => void): Changed {
  const room: Room = { rows, bytes: writeKeyBytes };
  return Object.assign(
    (table: string, key: Record<string, Value>, before?: string[]) => {
      try {
        room.rows -= 1;
        room.bytes -= keyBytesOf(key);
        if (room.rows < 0 || room.bytes < 0) throw new Reject(tooMany(rows));
        changed(table, key, before);
      } catch (error) {
        room.failed ??= { error };
        throw error;
      }
    },
    { room, maxRows: rows },
  );
}

/**
 * Throws the first error thrown while reporting or cascading a row, after the write: rows are stored before they are reported, and a
 * cascading delete can fail after deleting its parent rows, so a write that caught that error and went on would commit rows missing
 * from the commit log, or orphaned child rows.
 */
export function checkReported({ room }: Changed) {
  if (room.failed) throw room.failed.error;
}

// Foreign key reference from child table columns to parent table columns.
type Reference = { table: string; columns: string[]; parent: string; to: string[] };

export class Rows {
  /** Per synced table, its columns with their storage types, and its key. */
  readonly #tables: Map<string, { columns: Map<string, 'integer' | 'real' | 'text'>; key: string[] }>;
  // Outgoing foreign key references from table to parent tables.
  readonly #parents = new Map<string, Reference[]>();
  // Incoming foreign key references from child tables to table.
  readonly #children = new Map<string, Reference[]>();

  /** Initializes row handler with table definitions. */
  constructor(tables: SQLiteTable[]) {
    this.#tables = new Map(
      tables.map((table) => {
        const { name } = getTableConfig(table);
        const columns = new Map(Object.values(getColumns(table)).map((column) => [column.name, storageTypeOf(name, column)]));
        return [name, { columns, key: keyColumns(table) }];
      }),
    );
    checkParents(tables);
    for (const table of tables)
      for (const foreignKey of foreignKeysOf(table)) {
        const reference = { table: tableName(table), ...foreignKey };
        this.#parents.set(reference.table, [...(this.#parents.get(reference.table) ?? []), reference]);
        this.#children.set(reference.parent, [...(this.#children.get(reference.parent) ?? []), reference]);
      }
  }

  /** Checks whether a table name is tracked in synced tables. */
  has(table: string) {
    return this.#tables.has(table);
  }

  /**
   * Writes changes inside the caller's transaction, reporting modified rows to changed.
   * Applies upserts before deletes to prevent premature cascade deletion of moved child rows, so it refuses changes naming a row more
   * than once, which would end depending on that order; devices send one change per row.
   */
  write(query: Query, changes: Change[], changed: Changed) {
    const rows = new Set<string>();
    for (const change of changes) {
      const key =
        change.op === 'del' ? this.#keyOf(change.table, change.key) : keyOf(this.#table(change.table, change.row).key, change.row);
      const id = rowId(change.table, key);
      if (rows.has(id)) throw new Reject(`Changes name row ${change.table} ${JSON.stringify(key)} more than once`);
      rows.add(id);
    }
    const deleted = new Map<string, Record<string, Value>[]>();
    for (const change of changes) {
      if (change.op !== 'del') this.#upsert(query, change, changed);
      else if (deleted.has(change.table)) deleted.get(change.table)?.push(this.#keyOf(change.table, change.key));
      else deleted.set(change.table, [this.#keyOf(change.table, change.key)]);
    }
    for (const [table, keys] of deleted) this.delete(query, table, keys, changed);
    // Validates composite foreign keys across the updated row state.
    for (const change of changes) if (change.op !== 'del') this.check(query, change.table, change.row);
  }

  // Applies put or patch operations and reports successfully written keys to changed.
  #upsert(query: Query, change: Exclude<Change, { op: 'del' }>, changed: Changed) {
    const { key, columns } = this.#table(change.table, change.row);
    const rest = columns.filter((column) => !key.includes(column));
    const keyed = key.map((column) => change.row[column]);
    // Whether a write ran: changes() keeps reporting the last INSERT, UPDATE, or DELETE through the reads after it.
    let ran = false;
    if (change.op === 'put') {
      const update =
        rest.length > 0 ? `UPDATE SET ${rest.map((column) => `${quote(column)} = excluded.${quote(column)}`).join(', ')}` : 'NOTHING';
      query(
        `INSERT INTO ${quote(change.table)} (${quoteAll(columns)}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT (${quoteAll(key)}) DO ${update}`,
        ...columns.map((column) => change.row[column]),
      );
      ran = true;
    } else if (rest.length > 0) {
      // SQLite rewrites the index entries of every column an UPDATE sets, changed or not, and the cloud bills each one, so it sets
      // only those that differ, compared byte for byte, as a column's own collation could take a change of letter case as no change.
      // One column needs no read: a condition skips the update. Several are read first, as a condition would set them all once one
      // differs.
      const differs = (column: string) => `${quote(column)} IS NOT ? COLLATE BINARY`;
      const [only] = rest;
      if (rest.length === 1 && only !== undefined) {
        query(
          `UPDATE ${quote(change.table)} SET ${quote(only)} = ? WHERE ${whereKey(key)} AND ${differs(only)}`,
          change.row[only],
          ...keyed,
          change.row[only],
        );
        ran = true;
      } else {
        const [read] = query(
          `SELECT ${rest.map((column, index) => `${differs(column)} AS "${index}"`).join(', ')} FROM ${quote(change.table)} WHERE ${whereKey(key)}`,
          ...rest.map((column) => change.row[column]),
          ...keyed,
        );
        const differing = rest.filter((_, index) => read?.[index] === 1);
        if (differing.length > 0) {
          query(
            `UPDATE ${quote(change.table)} SET ${differing.map((column) => `${quote(column)} = ?`).join(', ')} WHERE ${whereKey(key)}`,
            ...differing.map((column) => change.row[column]),
            ...keyed,
          );
          ran = true;
        }
      }
    }
    // Reports the row under its key as stored, which a key column's collation can make differ from the key given: changes() counts only
    // the rows the write itself changed, as RETURNING would yield them, and RETURNING on each row multiplied the CPU time of a large
    // write on Cloudflare past the limit. A row an app trigger removed meanwhile is reported by the key given, so the commit records it gone.
    // @see probes/cloudflare/returning.ts
    if (!ran || Number(query('SELECT changes() AS n')[0]?.n) === 0) return;
    const [stored] = query(`SELECT ${quoteAll(key)} FROM ${quote(change.table)} WHERE ${whereKey(key)}`, ...keyed);
    changed(change.table, keyOf(key, stored ?? change.row));
  }

  // Synced table a row writes to, or why write rejects the row: table not synced, column not declared, value of another type than its
  // column, or primary key column missing.
  #known(table: string, row: Record<string, Value>) {
    const known = this.#tables.get(table);
    if (!known) return `Modified table is not a synced table: ${table}`;
    const unknown = Object.keys(row).find((column) => !known.columns.has(column));
    if (unknown !== undefined) return `Modified column is not declared on table ${table}: ${unknown}`;
    // SQLite would convert a value of another type (a number stored as text such as '5.0', text holding a number as that number), so
    // the row would not hold what was written; devices only send text for text columns and numbers for the others.
    for (const [column, value] of Object.entries(row)) {
      const storage = known.columns.get(column);
      if (value !== null && typeof value !== (storage === 'text' ? 'string' : 'number'))
        return `Column ${table}.${column} must be ${storage === 'text' ? 'text' : 'a number'}`;
    }
    const missing = known.key.find((column) => row[column] === undefined || row[column] === null);
    if (missing !== undefined) return `Table ${table} is missing primary key column ${missing}`;
    return known;
  }

  // Validates that table is synced, columns belong to table with values of their type, and primary keys are present.
  #table(table: string, row: Record<string, Value>) {
    const known = this.#known(table, row);
    if (typeof known === 'string') throw new Reject(known);
    return { key: known.key, columns: Object.keys(row) };
  }

  /** Primary key of a put or patch row, or undefined if write would reject the row before running it. */
  keyIn(table: string, row: Record<string, Value>) {
    const known = this.#known(table, row);
    return typeof known === 'string' ? undefined : keyOf(known.key, row);
  }

  // Validates delete operations to ensure only primary key columns are provided.
  #keyOf(table: string, key: Record<string, Value>) {
    const known = this.#table(table, key);
    if (known.columns.length !== known.key.length)
      throw new Reject(`Delete operation on table ${table} must specify only primary key columns`);
    return key;
  }

  /**
   * Deletes rows by primary key and recursively cascades to referencing child rows.
   * Counts pending rows and bytes before deleting to reject oversized operations before allocating memory.
   */
  delete(query: Query, table: string, keys: Record<string, Value>[], changed: Changed, readback?: Readback) {
    // Deletes matching rows in table, returning their primary keys (which child references target) to cascade further.
    const removed = (name: string, condition: string, values: string) => {
      const { key } = this.#tables.get(name) as { key: string[] };
      const [counted] = query(
        `SELECT count(*) AS rows, total(bytes) AS bytes FROM (SELECT ${sizedBy(key)} AS bytes FROM ${quote(name)} WHERE ${condition} LIMIT ?)`,
        values,
        changed.room.rows + 1,
      );
      if (Number(counted?.rows) > changed.room.rows || Number(counted?.bytes) > changed.room.bytes)
        throw new Reject(tooMany(changed.maxRows));
      const returning = readback ? `${quoteAll(key)}, ${readback.columns(name)}` : quoteAll(key);
      const rows = query(`DELETE FROM ${quote(name)} WHERE ${condition} RETURNING ${returning}`, values) as Record<string, Value>[];
      for (const row of rows) changed(name, keyOf(key, row), readback?.before(row));
      return rows.map((row) => keyOf(key, row));
    };
    const { key } = this.#tables.get(table) as { key: string[] };
    try {
      const deleted: [string, Record<string, Value>[]][] = [
        [table, among(key, keys).flatMap(([condition, values]) => removed(table, condition, values))],
      ];
      for (let batch = deleted.pop(); batch; batch = deleted.pop()) {
        const [name, rows] = batch;
        for (const child of this.#children.get(name) ?? []) {
          const parents = rows.map((row) =>
            Object.fromEntries(child.columns.map((column, index) => [column, row[child.to[index] as string]])),
          );
          for (const [condition, values] of among(child.columns, parents)) {
            const children = removed(child.table, condition, values);
            if (children.length > 0) deleted.push([child.table, children]);
          }
        }
      }
    } catch (error) {
      // Levels above (the parent rows) may already be deleted: a write that caught this and went on must still fail.
      changed.room.failed ??= { error };
      throw error;
    }
  }

  /** Verifies foreign key references for an updated row after writes commit. */
  check(query: Query, table: string, key: Record<string, Value>) {
    if (!this.#parents.has(table)) return;
    const { key: columns } = this.#tables.get(table) as { key: string[] };
    const [row] = query(`SELECT * FROM ${quote(table)} WHERE ${whereKey(columns)}`, ...columns.map((column) => key[column]));
    if (row) this.checkParents(query, table, row as Record<string, Value>);
  }

  /** Verifies that referencing columns in a row target existing parent rows. */
  checkParents(query: Query, table: string, row: Record<string, unknown>) {
    for (const reference of this.#parents.get(table) ?? []) {
      const values = reference.columns.map((column) => row[column]);
      if (values.some((value) => value === undefined || value === null)) continue;
      if (query(`SELECT 1 FROM ${quote(reference.parent)} WHERE ${whereKey(reference.to)}`, ...values).length === 0)
        throw new Reject(`Row in ${table} references missing parent in ${reference.parent}`);
    }
  }
}
