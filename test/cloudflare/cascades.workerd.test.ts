import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { foreignKey, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { SynclineSpace } from '../../src/cloudflare/index.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { deletion, left, rows, schema, tables } from '../support/test-cascades.ts';
import { expectBounded, fillRows, measured, scale } from '../worker/test-reads.ts';
import { connect, object, online, pull, put } from '../worker/test-space.ts';
import { note, TestSpace, tag } from '../worker/test-worker.ts';

// Cascades on Durable Object SQL: matching referencing rows byte for byte, and through the index the cloud builds on referencing columns.

const inSpace = <T>(body: Parameters<typeof measured<T>>[1]) => measured(env.SPACE.getByName(crypto.randomUUID()), body);

test('a cascade deletes only the rows referencing the deleted key byte for byte, whatever the referencing columns collation', () =>
  inSpace(({ raw, storage }) => {
    for (const sql of schema) raw.sql.exec(sql);
    const space = new Space(storage, tables);
    for (const sql of rows) raw.sql.exec(sql);
    space.push(deletion);
    expect(left((sql) => raw.sql.exec(sql).toArray())).toEqual({ single: ['s2'], double: ['d2'] });
  }));

test('deleting a parent of a two-column key: rowsRead has upper bound when the child table has N unreferencing rows', () =>
  inSpace(({ raw, storage, reads }) => {
    const shelf = sqliteTable('shelf', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
    const book = sqliteTable('book', { id: text().primaryKey(), a: text(), b: text() }, (table) => [
      foreignKey({ columns: [table.a, table.b], foreignColumns: [shelf.a, shelf.b] }),
    ]);
    defineTables(storage, [shelf, book]);
    const space = new Space(storage, [shelf, book]);
    fillRows(raw, 'shelf', 2, `'s' || i, 's'`);
    fillRows(raw, 'book', scale, `'b' || i, 's2', 's'`);
    reads.reset();
    space.push([{ client: 'c', id: 1, changes: [{ op: 'del', table: 'shelf', key: { a: 's1', b: 's' } }] }]);
    expect(raw.sql.exec("SELECT 1 FROM shelf WHERE a = 's1'").toArray()).toHaveLength(0);
    expectBounded(reads.total, `child table has ${scale} rows`);
  }));

// The runtime enforces foreign keys by default, and a synced table the integrator created may declare its own: an action of theirs would
// change rows without a trace in the commit log, and a check of theirs would refuse writes Syncline takes.

const enforced = (stub: DurableObjectStub) =>
  runInDurableObject(stub, (_, { storage }) => storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys === 1);

/** Runs statements in the object's storage, then restarts it; its stubs from before stay broken. */
async function restart(stub: DurableObjectStub, ...statements: string[]) {
  await runInDurableObject(stub, async (_, { storage }) => {
    for (const sql of statements) storage.sql.exec(sql);
    await storage.sync();
  });
  await runInDurableObject(stub, (_, state) => state.abort('Reset')).catch(() => undefined);
}

test.for(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'])(
  'in a synced table the integrator created referencing its parent ON DELETE %s, a child may come before its parent, and deleting the parent sends devices the deletion of both',
  async (action) => {
    const { name, cookie } = await online(1);
    await restart(
      object(name),
      'DROP TABLE tag',
      `CREATE TABLE tag (id TEXT PRIMARY KEY, note_id TEXT REFERENCES note (id) ON DELETE ${action}) WITHOUT ROWID`,
    );
    const phone = await connect(name, cookie);
    await phone.next();
    phone.push({ id: 1, changes: [put('tag', { id: 't1', note_id: 'n1' }), put('note', { id: 'n1', text: 'x' })] });
    expect(await phone.next()).toMatchObject({ message: { lmids: { c1: 1 }, patch: [{ op: 'put' }, { op: 'put' }] } });
    const before = (await pull(name, null)).cookie;
    phone.push({ id: 2, changes: [{ op: 'del', table: 'note', key: { id: 'n1' } }] });
    await phone.next();
    expect((await pull(name, before)).patch).toEqual([
      { op: 'del', table: 'note', key: { id: 'n1' } },
      { op: 'del', table: 'tag', key: { id: 't1' } },
    ]);
  },
);

test('a shared space whose synced table the integrator created with a foreign key does not have SQLite enforce it', async () => {
  const cabinet = () => env.CABINET.getByName('cabinet');
  await restart(
    cabinet(),
    'DROP TABLE project',
    'CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT, removed TEXT, parent TEXT REFERENCES project (id)) WITHOUT ROWID',
  );
  expect(await enforced(cabinet())).toBe(false);
});

test('a space whose retired table references a synced one in storage does not have SQLite enforce it until that table is dropped', () =>
  runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
    const { storage } = state;
    storage.sql.exec("INSERT INTO note (id, text) VALUES ('n1', 'x')");
    storage.sql.exec('CREATE TABLE memo (id TEXT PRIMARY KEY, note_id TEXT REFERENCES note (id)) WITHOUT ROWID');
    storage.sql.exec("INSERT INTO memo VALUES ('m1', 'n1')");
    await storage.sync();
    new SynclineSpace(state, env, { note, tag }, { retired: ['memo'] });
    storage.sql.exec("DELETE FROM note WHERE id = 'n1'");
    expect(storage.sql.exec('SELECT id FROM memo').toArray()).toEqual([{ id: 'm1' }]);
  }));

test('a space where only tables outside sync have foreign keys has SQLite enforce them as before', async () => {
  const { name } = await online(1);
  const own = 'CREATE TABLE own (id TEXT PRIMARY KEY, note_id TEXT REFERENCES note (id) ON DELETE CASCADE) WITHOUT ROWID';
  await restart(object(name), own);
  expect(await enforced(object(name))).toBe(true);
});

test('an object whose class creates such a table before calling super takes no request while SQLite enforces it', async () => {
  const stub = object(crypto.randomUUID());
  await runInDurableObject(stub, (_, state) => {
    const { storage } = state;
    storage.sql.exec('DROP TABLE tag');
    storage.sql.exec('CREATE TABLE tag (id TEXT PRIMARY KEY, note_id TEXT REFERENCES note (id)) WITHOUT ROWID');
    // The commit the start waits for takes long enough for a request to arrive during it
    const sync = storage.sync.bind(storage);
    Object.assign(storage, { sync: () => new Promise((resolve) => setTimeout(resolve, 100)).then(sync) });
    new TestSpace(state, env);
    expect(storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(1);
  });
  expect(await enforced(stub)).toBe(false);
});
