import { sql } from 'drizzle-orm';
import { blob, customType, getTableConfig, integer, numeric, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Transaction } from '../../src/cloud/transaction.ts';
import { keyBytes } from '../../src/protocol/limits.ts';
import type { Chunk } from '../../src/protocol/messages.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { ValidationError } from '../../src/tables/validation.ts';
import { cabinet, contents, doc, landedRequest, project, pullAll, rules, schema, viewer } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Server writes report stored primary key values (matching pushed writes from devices), so each touched row has a single representation
// in the commit log, preventing duplicate emission in pulls or mismatched prior bucket lookups.

const item = sqliteTable('item', { id: integer().primaryKey(), name: text() });

test('server write giving a primary key of another type than its column throws and records nothing', () => {
  const space = new Space(cloudStorage('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)'), [item]);
  const base = space.head();
  expect(() => space.mutate((tx) => tx.insert(item, { id: '5' as never, name: 'stamp' }))).toThrow('id: must be a number');
  expect(space.head()).toEqual(base);
});

test('server write reuses the same object across deletions: queued deletions snapshot keys at call time and delete all rows', () => {
  const space = new Space(cloudStorage('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)'), [item]);
  space.mutate((tx) => {
    tx.insert(item, { id: 1, name: 'stamp' });
    tx.insert(item, { id: 2, name: 'doorbell' });
  });
  const base = space.head();
  space.mutate((tx) => {
    const key = { id: 1 };
    tx.delete(item, key);
    key.id = 2;
    tx.delete(item, key);
  });
  const { patch } = pushedSince(space, base);
  expect(patch).toEqual([
    { op: 'del', table: 'item', key: { id: 1 } },
    { op: 'del', table: 'item', key: { id: 2 } },
  ]);
});

test.for(['update', 'upsert'] as const)('a server %s sets the key, which rewrites its indexes, only given no other column', (write) => {
  // SQLite fires an UPDATE OF trigger only when the statement sets that column. @see https://sqlite.org/lang_createtrigger.html
  const storage = cloudStorage('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)', 'CREATE TABLE rewrite (id INTEGER PRIMARY KEY)');
  storage.sql.exec('CREATE TRIGGER keyed AFTER UPDATE OF id ON item BEGIN INSERT OR IGNORE INTO rewrite VALUES (new.id); END');
  const space = new Space(storage, [item]);
  const rewrites = () => storage.sql.exec('SELECT id FROM rewrite').toArray().length;
  space.mutate((tx) => tx.insert(item, { id: 1, name: 'stamp' }));
  space.mutate((tx) => tx[write](item, { id: 1, name: 'doorbell', extra: 'x' } as never));
  expect(rewrites()).toBe(0);
  // Giving only the key (an undefined column is not given) still touches the row, so devices receive it again.
  const { patch } = space.mutate((tx) => tx[write](item, { id: 1, name: undefined }));
  expect([rewrites(), patch]).toEqual([1, [{ op: 'put', table: 'item', key: { id: 1 }, row: { id: 1, name: 'doorbell' } }]]);
});

test.for([{ name: 'stamp' }, { id: null, name: 'stamp' }])(
  'a server write without its primary key (%o) throws and writes nothing, rather than letting SQLite assign a rowid devices never learn',
  (row) => {
    const storage = cloudStorage('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)');
    const space = new Space(storage, [item]);
    const base = space.head();
    expect(() => space.mutate((tx) => tx.insert(item, row as never))).toThrow('Write on table item is missing primary key id');
    expect(space.head()).toEqual(base);
    expect(storage.sql.exec('SELECT * FROM item').toArray()).toEqual([]);
  },
);

const pair = sqliteTable(
  'pair',
  {
    left: text().notNull(),
    right: integer().notNull(),
    name: text(),
    stamp: integer().$onUpdateFn(() => 42),
  },
  (table) => [primaryKey({ columns: [table.left, table.right] })],
);

test.for([
  [{ left: 'a', right: 1, name: 'renamed' }, 'renamed'],
  [{ left: 'a', right: 1 }, 'first'],
] as const)('a server update on a composite key %o stores %s and fills the $onUpdateFn column', ([row, name]) => {
  const space = new Space(
    cloudStorage('CREATE TABLE pair (left TEXT NOT NULL, right INTEGER NOT NULL, name TEXT, stamp INTEGER, PRIMARY KEY (left, right))'),
    [pair],
  );
  space.mutate((tx) => tx.insert(pair, { left: 'a', right: 1, name: 'first', stamp: 0 }));
  const base = space.head();
  space.mutate((tx) => tx.update(pair, row));
  expect(pushedSince(space, base).patch).toEqual([
    { op: 'put', table: 'pair', key: { left: 'a', right: 1 }, row: { left: 'a', right: 1, name, stamp: 42 } },
  ]);
});

/** Rows modified after base (pull delta returned in a single chunk). */
function pushedSince(space: Space, base: ReturnType<Space['head']>) {
  const pulled = space.pull({ cookie: base }, 1_000_000_000);
  if (!('cookie' in pulled)) throw new Error('Expected pull to complete in a single chunk');
  return pulled;
}

const note = sqliteTable('note', { id: text().primaryKey(), body: text() });
/** Text built from UTF-16 code units, including lone surrogates, which uniform code point sampling almost never yields. */
const text16 = fc.string({
  unit: fc.oneof(fc.constantFrom('\uD800', '\uDBFF', '\uDC00', '\uDFFF'), fc.string({ unit: 'binary', minLength: 1, maxLength: 1 })),
  maxLength: 6,
});

test('server writes store or delete by any text exactly, or throw ValidationError exactly when it holds a lone surrogate', () => {
  const write = fc.constantFrom('insert', 'upsert', 'update', 'delete');
  fc.assert(
    fc.property(write, text16, text16, (kind, id, body) => {
      const storage = cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT)');
      const space = new Space(storage, [note]);
      space.mutate((tx) => tx.insert(note, { id: 'base', body: 'x' }));
      const row: { id: string; body?: string } = kind === 'update' ? { id: 'base', body } : kind === 'delete' ? { id } : { id, body };
      const malformed = !row.id.isWellFormed() || !(row.body ?? '').isWellFormed();
      try {
        space.mutate((tx) => tx[kind](note, row));
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        expect(malformed).toBe(true);
        return;
      }
      expect(malformed).toBe(false);
      expect(storage.sql.exec('SELECT id, body FROM note WHERE id = ?', row.id).toArray()).toEqual(kind === 'delete' ? [] : [row]);
    }),
  );
});

test('a shared space server write updates a cloud-only table row unrecorded, beside a synced row recorded in its bucket', () => {
  const audit = sqliteTable('audit', { id: text().primaryKey(), note: text() });
  const storage = cloudStorage(...schema, 'CREATE TABLE audit (id TEXT PRIMARY KEY, note TEXT)');
  storage.sql.exec("INSERT INTO audit VALUES ('a1', 'old')");
  const space = new Space(storage, [project, doc], { shared: { buckets: rules } });
  space.mutate((tx) => {
    tx.update(audit, { id: 'a1', note: 'new' });
    tx.insert(project, { id: 'p1', status: 'published' });
  });
  expect(storage.sql.exec('SELECT id, note FROM audit').toArray()).toEqual([{ id: 'a1', note: 'new' }]);
  expect(contents(pullAll(space, viewer, { cookie: null }))).toEqual(['project/p1']);
});

test('a server write storing bytes in a text column of a table created without STRICT throws ValidationError and stores nothing', () => {
  const storage = cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT)');
  const space = new Space(storage, [note]);
  const writing = () => space.mutate((tx) => tx.insert(note, { id: 'n1', body: new Uint8Array([1]) as never }));
  expect(writing).toThrow(new ValidationError('note', [{ path: ['body'], message: 'must be text' }]));
  expect(writing).toThrow(expect.objectContaining({ name: 'ValidationError' }));
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([]);
});

test('a server write storing NULL in a column declared not null, in a table created without that constraint, throws ValidationError and stores nothing', () => {
  const storage = cloudStorage('CREATE TABLE memo (id TEXT PRIMARY KEY, title TEXT)');
  const memo = sqliteTable('memo', { id: text().primaryKey(), title: text().notNull() });
  const space = new Space(storage, [memo]);
  const writing = () => space.mutate((tx) => tx.insert(memo, { id: 'm1', title: null as never }));
  expect(writing).toThrow(new ValidationError('memo', [{ path: ['title'], message: 'must not be null' }]));
  expect(storage.sql.exec('SELECT id FROM memo').toArray()).toEqual([]);
});

test('a server write of a number an integer column cannot hold exactly throws ValidationError, whether or not the table is STRICT', () => {
  const counter = sqliteTable('counter', { id: text().primaryKey(), n: integer() });
  // A cloud-only column of a type STRICT tables do not take makes the table Syncline creates not STRICT.
  const loose = sqliteTable('counter', { id: text().primaryKey(), n: integer(), amount: numeric() });
  const write = (cloudTable: typeof counter | typeof loose, n: number) => () => {
    const storage = cloudStorage();
    defineTables(storage, [cloudTable], [counter]);
    new Space(storage, [counter]).mutate((tx) => tx.insert(counter, { id: 'c1', n }));
  };
  const invalid = new ValidationError('counter', [{ path: ['n'], message: 'must be an integer' }]);
  for (const n of [2 ** 53, 2 ** 53 + 2, 1e20, 1.5, -0.5, Number.POSITIVE_INFINITY])
    for (const table of [counter, loose]) expect(write(table, n)).toThrow(invalid);
});

// A custom type may bind an SQL expression, which server writes do not inspect.
const lowered = customType<{ data: string }>({ dataType: () => 'text', toDriver: (value) => sql`lower(${value})` });
const shape = sqliteTable('shape', {
  id: text().primaryKey(),
  done: integer({ mode: 'boolean' }),
  at: integer({ mode: 'timestamp' }),
  data: text({ mode: 'json' }),
  label: text(),
  count: integer(),
  ratio: real(),
  name: lowered(),
});
// Cloud-only: columns of types synced tables refuse take any value; a real column still takes only finite numbers.
const ledger = sqliteTable('ledger', { id: text().primaryKey(), amount: numeric(), bytes: blob(), ratio: real() });
const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;

test.for([
  [shape, 'done', true, undefined],
  [shape, 'done', 'false', 'must be a boolean'],
  [shape, 'done', 1, 'must be a boolean'],
  [shape, 'at', new Date(0), undefined],
  [shape, 'at', 5, 'must be a Date'],
  [shape, 'at', new Date(Number.NaN), 'number is NaN, which SQLite stores as NULL'],
  [shape, 'data', { a: 1 }, undefined],
  [shape, 'data', 1n, 'must be a value JSON can encode'],
  [shape, 'data', () => 1, 'must be a value JSON can encode'],
  [shape, 'data', cyclic, 'must be a value JSON can encode'],
  [shape, 'label', 'x', undefined],
  [shape, 'label', 5, 'must be text'],
  [shape, 'label', true, 'must be text'],
  [shape, 'label', 1n, 'must be text'],
  [shape, 'label', '\uD800', 'text contains a lone surrogate'],
  [shape, 'count', -0, undefined],
  [shape, 'count', '5', 'must be a number'],
  [shape, 'count', 1.5, 'must be an integer'],
  [shape, 'count', 2 ** 53, 'must be an integer'],
  [shape, 'ratio', -0, undefined],
  [shape, 'ratio', '1.5', 'must be a number'],
  [shape, 'ratio', Number.POSITIVE_INFINITY, 'must be a finite number'],
  [shape, 'name', 'ABC', undefined],
  [ledger, 'amount', '1.50', undefined],
  [ledger, 'bytes', Uint8Array.of(1), undefined],
  [ledger, 'ratio', Number.NEGATIVE_INFINITY, 'must be a finite number'],
] as const)(
  'a server write giving %s.%s the value %s refuses it when it would not read back as written: %s',
  ([table, field, value, message]) => {
    const storage = cloudStorage();
    defineTables(storage, [shape, ledger], [shape]);
    const writing = () => new Space(storage, [shape]).mutate((tx) => tx.insert(table as typeof shape, { id: 'r1', [field]: value }));
    if (message === undefined) expect(writing).not.toThrow();
    else expect(writing).toThrow(new ValidationError(getTableConfig(table).name, [{ path: [field], message }]));
  },
);

test('a server write whose primary key serializes over keyBytes throws ValidationError naming its size, as the device does, and stores nothing', () => {
  const storage = cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT)');
  const space = new Space(storage, [note]);
  const writing = () => space.mutate((tx) => tx.insert(note, { id: 'k'.repeat(600), body: 'b' }));
  const message = `primary key serialized to JSON is 609 bytes, exceeding ${keyBytes}: pull continuation cursor carries it in the URL`;
  expect(writing).toThrow(new ValidationError('note', [{ path: [], message }]));
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([]);
});

test('a shared space server write that catches a failed statement and goes on writing commits the rest, each row reported from its bucket before the write', () => {
  const { space, publish } = cabinet();
  publish('p1');
  const landed = landedRequest(pullAll(space, viewer, { cookie: null }));
  space.mutate((tx) => {
    try {
      tx.update(project, { id: 'p1', status: null as never });
    } catch {
      // The integrator recovers from the failed statement: the transaction is still open.
    }
    tx.insert(project, { id: 'p2', status: 'published' });
    tx.update(project, { id: 'p1', status: 'draft' });
  });
  const patch = pullAll(space, viewer, landed).flatMap((chunk) => (chunk as Chunk).patch);
  expect(patch).toEqual([
    { op: 'put', table: 'project', key: { id: 'p2' }, row: { id: 'p2', status: 'published' } },
    { op: 'del', table: 'project', key: { id: 'p1' } },
  ]);
});

test.for([
  [
    'before its first write',
    async (tx: Transaction) => {
      await tx.select().from(note);
      tx.insert(note, { id: 'n1', body: 'b' });
    },
  ],
  [
    'between its writes',
    async (tx: Transaction) => {
      tx.insert(note, { id: 'n1', body: 'b' });
      await tx.select().from(note);
      tx.insert(note, { id: 'n2', body: 'b' });
    },
  ],
] as const)('an async server write awaiting %s throws and stores nothing, and its writes after the await throw', async ([, write]) => {
  const storage = cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT)');
  const space = new Space(storage, [note]);
  const base = space.head();
  let pending: Promise<void> = Promise.resolve();
  const thrown = (() => {
    try {
      space.mutate((tx) => (pending = write(tx)));
    } catch (error) {
      return error;
    }
  })();
  const late = await pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([]);
  expect(space.head()).toEqual(base);
  expect(thrown).toEqual(new Error('A server write returned a Promise: write must run synchronously, so await before calling mutate'));
  expect(late).toEqual(new Error('Transaction is closed: tx was used after its server write returned'));
});
