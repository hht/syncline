import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { foldCase } from '../sqlite/sql.ts';
import { type Query, queryOf, type Storage } from '../sqlite/storage.ts';
import { retiredOf, tableAndColumn } from '../tables/declaration.ts';
import { keyColumns } from '../tables/keys.ts';
import { foreignKeysOf, tableName } from '../tables/table-definitions.ts';

/**
 * Leaves the foreign keys the schema declares to Syncline where the integrator created the table with them too. The runtime enforces
 * foreign keys by default: SQLite would then delete or change the referencing rows without a trace in the commit log, leaving them on
 * devices, or refuse the deletion the schema says cascades, or a child written before its parent. Tables Syncline creates carry none, and
 * one the schema does not declare is the integrator's own, as a trigger is, and goes on working.
 * A key naming a retired table or column stays Syncline's too, though the schema no longer declares it: the table is dropped 30 days
 * later, which SQLite would refuse, or carry out by deleting synced rows referencing it, and the column stays for good, so its key would
 * go on refusing or changing what the schema no longer says it does.
 */

/** Whether storage holds a foreign key the schema declares for `table`: from the same columns to the same ones of the same table. */
function holdsDeclared(query: Query, table: SQLiteTable, tables: SQLiteTable[]) {
  const pairs = query(
    'SELECT id, seq, "table" AS parent, "from" AS child, "to" AS target FROM pragma_foreign_key_list(?)',
    tableName(table),
  );
  const stored = Map.groupBy(pairs, ({ id }) => id);
  const same = (stored: unknown, declared: string | undefined) => foldCase(String(stored)) === foldCase(String(declared));
  return foreignKeysOf(table).some(({ parent, columns, to }) => {
    const parentTable = tables.find((each) => tableName(each) === parent);
    // A key naming no target column means the primary key's, in its order
    const primary = parentTable ? keyColumns(parentTable) : [];
    return [...stored.values()].some(
      (key) =>
        key.length === columns.length &&
        columns.every((column, at) =>
          key.some(
            (pair) => same(pair.parent, parent) && same(pair.child, column) && same(pair.target ?? primary[Number(pair.seq)], to[at]),
          ),
        ),
    );
  });
}

/**
 * Whether storage holds a foreign key naming a retired table, on either side, or a retired column. A name in `keep`, the cloud-only
 * tables, is the integrator's own again.
 */
function namesRetired(query: Query, tables: SQLiteTable[], declared: string[], keep: SQLiteTable[]) {
  // Not there yet at an object's first start
  const recording = query("SELECT 1 FROM pragma_table_info('_syncline_retired') LIMIT 1").length > 0;
  const recorded = recording ? query('SELECT name FROM _syncline_retired').map(({ name }) => String(name)) : [];
  const synced = new Set(tables.map((table) => foldCase(tableName(table))));
  const own = new Set(keep.map((table) => foldCase(tableName(table))).filter((name) => !synced.has(name)));
  const retired = new Set([...declared, ...recorded].map(foldCase).filter((name) => !own.has(tableAndColumn(name)[0])));
  if (retired.size === 0) return false;
  const names = (...parts: unknown[]) => retired.has(foldCase(parts.map(String).join('.')));
  // Every start reads this: only the tables whose definition holds a key, which none Syncline creates does. The runtime refuses a pragma
  // naming a table of its own
  return query("SELECT name FROM sqlite_schema WHERE type = 'table' AND instr(upper(sql), 'REFERENCES') > 0")
    .map(({ name }) => String(name))
    .filter((name) => !name.startsWith('_cf_'))
    .some((child) =>
      query('SELECT "table" AS parent, "from" AS part, "to" AS target FROM pragma_foreign_key_list(?)', child).some(
        ({ parent, part, target }) => names(child) || names(parent) || names(child, part) || names(parent, target),
      ),
    );
}

/** Turns enforcement off, for the connection the object holds until it restarts; returns whether it is off. */
function turnOff(query: Query) {
  query('PRAGMA foreign_keys = OFF');
  return query('PRAGMA foreign_keys')[0]?.foreign_keys === 0;
}

/**
 * Turns foreign key enforcement off for the whole object, which SQLite allows only as one, if storage holds a foreign key the schema
 * declares, or one naming a retired table or column; `retired` is the option as given, `keep` the cloud-only tables. Called as the
 * object starts, before it writes: SQLite ignores the pragma within a transaction, and the runtime opens one at the first write until the
 * next turn of the event loop. A subclass that wrote before calling super holds one open, so requests then wait for its commit.
 * @see https://sqlite.org/pragma.html#pragma_foreign_keys
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/util/sqlite.c%2B%2B#L589 (allowed)
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L355 (the transaction)
 */
export function ignoreNativeReferences(ctx: DurableObjectState, tables: SQLiteTable[], keep: SQLiteTable[], retired: unknown = []) {
  const query = queryOf(ctx.storage as unknown as Storage);
  const held = tables.some((table) => holdsDeclared(query, table, tables)) || namesRetired(query, tables, retiredOf(retired), keep);
  if (!held || turnOff(query)) return;
  void ctx.blockConcurrencyWhile(async () => {
    do await ctx.storage.sync();
    while (!turnOff(query));
  });
}
