import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { foreignKey, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import { dropRetired, nextDrop, retiredGrace } from '../../src/cloud/evolution.ts';
import { Space } from '../../src/cloud/space.ts';
import { SynclineSharedSpace, SynclineSpace } from '../../src/cloudflare/index.ts';
import { ignoreNativeReferences } from '../../src/cloudflare/native-references.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { deletion, left, rows, schema, tables } from '../support/test-cascades.ts';
import { expectBounded, fillRows, measured, scale } from '../worker/test-reads.ts';
import { connect, object, online, pull, put } from '../worker/test-space.ts';
import { note, TestSpace } from '../worker/test-worker.ts';

// Cascades on Durable Object SQL: matching referencing rows byte for byte, and through the index the cloud builds on referencing columns.

const inSpace = <T>(body: Parameters<typeof measured<T>>[1]) => measured(env.SPACE.getByName(crypto.randomUUID()), body);

const shelf = sqliteTable('shelf', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
const book = sqliteTable('book', { id: text().primaryKey(), a: text(), b: text() }, (table) => [
  foreignKey({ columns: [table.a, table.b], foreignColumns: [shelf.a, shelf.b] }),
]);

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

const memo = sqliteTable('memo', { id: text().primaryKey(), note_id: text() });
const referencing = sqliteTable('memo', { id: text().primaryKey(), note_id: text().references(() => note.id) });
/** What is left of memo once note_id is retired. */
const bare = sqliteTable('memo', { id: text().primaryKey() });
const memoOf = (key: string) => `CREATE TABLE memo (id TEXT PRIMARY KEY, note_id TEXT ${key}) WITHOUT ROWID`;
const toNote = 'REFERENCES note (id)';

test('a shared space leaves a foreign key the schema declares to Syncline too', () =>
  runInDurableObject(env.CABINET.getByName('cabinet'), async (_, state) => {
    state.storage.sql.exec(memoOf(toNote));
    state.storage.sql.exec('CREATE TABLE note (id TEXT PRIMARY KEY, text TEXT) WITHOUT ROWID');
    await state.storage.sync();
    const broadcast = () => env.CABINET_BROADCAST;
    new SynclineSharedSpace(state, env, { schema: { note, memo: referencing }, rules: { all: { note: {}, memo: {} } }, broadcast });
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(0);
  }));

const bookOf = (columns: string) =>
  `CREATE TABLE book (id TEXT PRIMARY KEY, a TEXT, b TEXT, FOREIGN KEY (${columns}) REFERENCES shelf) WITHOUT ROWID`;

// Off only for a foreign key the schema declares too: any other is the integrator's own and goes on working.
test.for([
  { of: 'a synced table, declared', sql: memoOf(toNote), schema: { note, memo: referencing }, off: true },
  {
    of: 'a synced table, declared, named in another case',
    sql: memoOf('REFERENCES NOTE (id)'),
    schema: { note, memo: referencing },
    off: true,
  },
  { of: 'a synced table, declared to another table', sql: memoOf('REFERENCES own (id)'), schema: { note, memo: referencing }, off: false },
  { of: 'a synced table, declared, naming no column', sql: memoOf('REFERENCES note'), schema: { note, memo: referencing }, off: true },
  {
    of: 'a synced table, declared to another column',
    sql: memoOf('REFERENCES note (text)'),
    schema: { note, memo: referencing },
    off: false,
  },
  {
    of: 'a synced table, declared with fewer columns',
    sql: 'CREATE TABLE memo (id TEXT PRIMARY KEY, note_id TEXT, text TEXT, FOREIGN KEY (note_id, text) REFERENCES note (id, text)) WITHOUT ROWID',
    schema: { note, memo: referencing },
    off: false,
  },
  { of: 'a synced table, not declared', sql: memoOf(toNote), schema: { note, memo }, off: false },
  { of: 'a synced table, not declared, cascading', sql: memoOf(`${toNote} ON DELETE CASCADE`), schema: { note, memo }, off: false },
  { of: 'a synced table, declared of two columns', sql: bookOf('a, b'), schema: { shelf, book }, off: true },
  { of: 'a synced table, declared of two columns, pairing them otherwise', sql: bookOf('b, a'), schema: { shelf, book }, off: false },
  { of: 'a table outside sync', sql: memoOf(toNote), schema: { note }, off: false },
  { of: 'no table, though one is declared', sql: memoOf(''), schema: { note, memo: referencing }, off: false },
])('with a foreign key in storage of $of, a start turns enforcement off: $off', ({ sql, schema, off }) =>
  runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
    state.storage.sql.exec(sql);
    await state.storage.sync();
    new SynclineSpace(state, env, schema);
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(off ? 0 : 1);
  }),
);

test('a start asks for the foreign keys of no table while none is retired, and else only of tables defining one', () =>
  inSpace(({ raw, storage }) => {
    defineTables(storage, [note]);
    raw.sql.exec('DELETE FROM _syncline_retired');
    for (let table = 0; table < 100; table += 1) raw.sql.exec(`CREATE TABLE own${table} (id TEXT PRIMARY KEY)`);
    raw.sql.exec('CREATE TABLE memo (id TEXT PRIMARY KEY, note_id TEXT REFERENCES gone (id))');
    const statements = vi.spyOn(storage.sql, 'exec');
    const asked = (retired: string[]) => {
      statements.mockClear();
      ignoreNativeReferences({ storage, blockConcurrencyWhile: () => undefined } as unknown as DurableObjectState, [note], [], retired);
      const calls = statements.mock.calls.map(([sql, ...bindings]) => [sql, ...bindings].join(' '));
      return {
        schema: calls.filter((sql) => sql.includes('sqlite_schema')).length,
        keys: calls.filter((sql) => sql.includes('foreign_key_list')),
      };
    };
    // The declared table is always asked for: the integrator may have created it with the key the schema declares
    expect(asked([])).toEqual({ schema: 0, keys: [expect.stringContaining('note')] });
    expect(asked(['gone'])).toEqual({ schema: 1, keys: [expect.stringContaining('note'), expect.stringContaining('memo')] });
  }));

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

// What is retired leaves the schema, but its foreign keys stay in storage: a table's until it is dropped 30 days later, a column's for good.
const ownOf = (key: string) => `CREATE TABLE own (id TEXT PRIMARY KEY, attic_id TEXT ${key})`;

test.for([
  { of: 'a retired table to a synced one', sql: memoOf('REFERENCES NOTE (id)'), retired: ['Memo'], off: true },
  { of: 'a retired table to another', sql: memoOf('REFERENCES attic (id)'), retired: ['memo', 'attic'], off: true },
  { of: 'a synced table to a retired one', sql: memoOf('REFERENCES Attic (id)'), retired: ['attic'], synced: { note, memo }, off: true },
  { of: 'a retired column', sql: memoOf(toNote), retired: ['memo.Note_id'], synced: { note, memo: bare }, off: true },
  {
    of: 'a synced table to a retired column',
    sql: memoOf('REFERENCES note (slug)'),
    retired: ['note.slug'],
    synced: { note, memo },
    off: true,
  },
  { of: 'a table of your own to a retired one', sql: ownOf('REFERENCES attic (id)'), retired: ['attic'], off: true },
  { of: 'a table of your own to a synced one', sql: ownOf(toNote), retired: ['attic', 'note.old'], off: false },
])(
  'with a foreign key of $of, starts turn enforcement off, also once only storage names it: $off',
  async ({ sql, retired, synced, off }) => {
    await runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
      state.storage.sql.exec(sql);
      await state.storage.sync();
      const on = () => state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys;
      new SynclineSpace(state, env, synced ?? { note }, { retired });
      expect(on()).toBe(off ? 0 : 1);
      await state.storage.sync();
      state.storage.sql.exec('PRAGMA foreign_keys = ON');
      new SynclineSpace(state, env, synced ?? { note });
      expect(on()).toBe(off ? 0 : 1);
    });
  },
);

test('a retired name declared as a cloud-only table keeps the foreign keys the integrator gave it', () =>
  runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
    state.storage.sql.exec(memoOf(toNote));
    await state.storage.sync();
    new SynclineSpace(state, env, { note }, { retired: ['memo'], cloud: { memo } });
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(1);
  }));

test('a shared space starts with enforcement off too while a key names a retired table', () =>
  runInDurableObject(env.CABINET.getByName(crypto.randomUUID()), async (_, state) => {
    state.storage.sql.exec(memoOf('references attic (id)'));
    await state.storage.sync();
    const broadcast = () => env.CABINET_BROADCAST;
    new SynclineSharedSpace(state, env, { schema: { note, memo }, rules: { all: { note: {}, memo: {} } }, broadcast, retired: ['attic'] });
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(0);
  }));

test('a key naming a retired column of a synced table a cloud table replaces turns enforcement off, however SQLite compares text', () =>
  runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
    state.storage.sql.exec(memoOf(toNote.toLowerCase()));
    await state.storage.sync();
    state.storage.sql.exec('PRAGMA case_sensitive_like = ON');
    const replacing = sqliteTable('memo', { id: text().primaryKey(), text: text(), own: text() });
    new SynclineSpace(state, env, { note, memo: bare }, { retired: ['memo.note_id'], cloud: { memo: replacing } });
    expect(state.storage.sql.exec('PRAGMA foreign_keys').one().foreign_keys).toBe(0);
  }));

test('a retired parent sorting before its retired child is dropped with its rows referenced, and the child after it', () =>
  runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
    const { sql } = state.storage;
    sql.exec('CREATE TABLE attic (id TEXT PRIMARY KEY) WITHOUT ROWID');
    sql.exec(memoOf('REFERENCES attic (id)'));
    sql.exec("INSERT INTO attic VALUES ('a1')");
    sql.exec("INSERT INTO memo VALUES ('m1', 'a1')");
    await state.storage.sync();
    new SynclineSpace(state, env, { note }, { retired: ['attic', 'memo'] });
    const query = (text: string, ...values: unknown[]) => sql.exec(text, ...values).toArray();
    const due = Date.now() + retiredGrace;
    dropRetired(query, [], due);
    dropRetired(query, [], due);
    expect(nextDrop(query, [])).toBeUndefined();
  }));

test.for(['CASCADE', 'SET NULL', 'RESTRICT', 'NO ACTION'])(
  'dropping a retired table leaves the rows referencing it ON DELETE %s as they are, synced or your own',
  (action) =>
    runInDurableObject(object(crypto.randomUUID()), async (_, state) => {
      const { sql } = state.storage;
      sql.exec('CREATE TABLE attic (id TEXT PRIMARY KEY) WITHOUT ROWID');
      sql.exec(memoOf(`REFERENCES attic (id) ON DELETE ${action}`));
      sql.exec(ownOf(`REFERENCES attic (id) ON DELETE ${action}`));
      for (const row of ["attic VALUES ('a1')", "memo VALUES ('m1', 'a1')", "own VALUES ('o1', 'a1')"]) sql.exec(`INSERT INTO ${row}`);
      await state.storage.sync();
      new SynclineSpace(state, env, { note, memo }, { retired: ['attic'] });
      const query = (text: string, ...values: unknown[]) => sql.exec(text, ...values).toArray();
      dropRetired(query, [], Date.now() + retiredGrace);
      expect(nextDrop(query, [])).toBeUndefined();
      expect(query('SELECT * FROM memo')).toEqual([{ id: 'm1', note_id: 'a1' }]);
      expect(query('SELECT * FROM own')).toEqual([{ id: 'o1', attic_id: 'a1' }]);
      sql.exec("INSERT INTO memo VALUES ('m2', 'a1')");
    }),
);

test('a synced row that rows of a retired table reference can be deleted by a device', async () => {
  const { name, cookie } = await online(1);
  await restart(
    object(name),
    "INSERT INTO note (id, text) VALUES ('n1', 'x')",
    memoOf(toNote),
    "INSERT INTO memo VALUES ('m1', 'n1')",
    "INSERT INTO _syncline_retired VALUES ('memo', 0)",
  );
  const phone = await connect(name, cookie);
  await phone.next();
  phone.push({ id: 1, changes: [{ op: 'del', table: 'note', key: { id: 'n1' } }] });
  expect(await phone.next()).toMatchObject({ message: { lmids: { c1: 1 }, patch: [{ op: 'del', table: 'note', key: { id: 'n1' } }] } });
});
