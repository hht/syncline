import { quote } from '../sqlite/sql.ts';

/**
 * Keeps SQLite from acting on the foreign keys of synced tables the integrator created: Syncline enforces the declared ones itself. The
 * runtime enforces foreign keys by default, and an action of SQLite's would delete or change rows the commit log never names, which
 * devices would keep, while a check of SQLite's would refuse a child written before its parent. Tables Syncline creates carry none.
 * What it should not know: which foreign keys the schema declares.
 */

/** Turns enforcement off, for the connection the object holds until it restarts; returns whether it is off. */
function turnOff({ sql }: DurableObjectStorage) {
  sql.exec('PRAGMA foreign_keys = OFF');
  return sql.exec('PRAGMA foreign_keys').one().foreign_keys === 0;
}

/**
 * Turns foreign key enforcement off for the whole object if one of the tables named, the synced and the retired ones, references another
 * in storage: a retired one would still refuse the deletion of a parent, and its parent's own drop, until it is dropped. Called as the
 * object starts, before it writes: SQLite ignores the pragma within a transaction, and the runtime opens one at the first write until the
 * next turn of the event loop. A subclass that wrote before calling super holds one open, so requests then wait for its commit.
 * @see https://sqlite.org/pragma.html#pragma_foreign_keys
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/util/sqlite.c%2B%2B#L589 (allowed)
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L355 (the transaction)
 */
export function ignoreNativeReferences(ctx: DurableObjectState, tables: string[]) {
  const { storage } = ctx;
  const references = (table: string) => storage.sql.exec(`PRAGMA foreign_key_list(${quote(table)})`).toArray().length > 0;
  if (!tables.some(references) || turnOff(storage)) return;
  void ctx.blockConcurrencyWhile(async () => {
    do await storage.sync();
    while (!turnOff(storage));
  });
}
