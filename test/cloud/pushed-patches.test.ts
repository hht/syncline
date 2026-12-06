import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Change, Mutation } from '../../src/protocol/messages.ts';
import { unchunked } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A pushed patch writes only the columns whose values differ from the stored row, compared byte for byte: SQLite rewrites the index
// entries of every column an UPDATE sets, and bills each, whether or not its value changed.

const item = sqliteTable('item', { id: text().primaryKey(), amount: integer(), unit: text(), size: real() });
const createItem = 'CREATE TABLE item (id TEXT PRIMARY KEY, amount INTEGER, unit TEXT, size REAL)';

/** Space holding item i1 (10, KG, 1.5), with `set` listing the columns each later UPDATE of item sets, as SQLite chooses them. */
function opened() {
  const storage = cloudStorage(createItem);
  const space = new Space(storage, [item]);
  space.mutate((tx) => tx.insert(item, { id: 'i1', amount: 10, unit: 'KG', size: 1.5 }));
  storage.sql.exec('CREATE TABLE updated (n INTEGER PRIMARY KEY, col TEXT)');
  for (const column of ['amount', 'unit', 'size'])
    storage.sql.exec(
      `CREATE TRIGGER set_${column} AFTER UPDATE OF ${column} ON item BEGIN INSERT INTO updated (col) VALUES ('${column}'); END`,
    );
  const set = () =>
    storage.sql
      .exec('SELECT col FROM updated ORDER BY n')
      .toArray()
      .map(({ col }) => col);
  const stored = () => storage.sql.exec('SELECT * FROM item ORDER BY id').toArray();
  return { storage, space, base: space.head(), set, stored };
}

const patch = (id: number, row: Record<string, string | number | null>): Mutation => ({
  client: 'a',
  id,
  changes: [{ op: 'patch', table: 'item', row: { id: 'i1', ...row } } satisfies Change],
});

/** Rows the commits after base hold, as a device pulling from base receives them. */
function pulledSince(space: Space, base: ReturnType<Space['head']>) {
  const pulled = space.pull({ cookie: base }, unchunked);
  if (!('cookie' in pulled)) throw new Error('Expected pull to complete in a single chunk');
  return pulled.patch;
}

test('a pushed patch sets only the columns whose values differ from the stored row', () => {
  const { space, base, set, stored } = opened();
  expect(space.push([patch(1, { amount: 30, unit: 'KG', size: 1.5 })])?.lmids).toEqual({ a: 1 });
  expect(set()).toEqual(['amount']);
  expect(stored()).toEqual([{ id: 'i1', amount: 30, unit: 'KG', size: 1.5 }]);
  expect(pulledSince(space, base)).toEqual([
    { op: 'put', table: 'item', key: { id: 'i1' }, row: { id: 'i1', amount: 30, unit: 'KG', size: 1.5 } },
  ]);
});

test('a pushed patch whose columns all match the stored row writes nothing and leaves the row out of its commit, still confirmed', () => {
  const { space, base, set, stored } = opened();
  expect(space.push([patch(1, { amount: 10, unit: 'KG' })])?.lmids).toEqual({ a: 1 });
  expect(set()).toEqual([]);
  expect(stored()).toEqual([{ id: 'i1', amount: 10, unit: 'KG', size: 1.5 }]);
  expect(pulledSince(space, base)).toEqual([]);
});

test('patched values compare byte for byte: letter case, NULL against empty text, and text differing after a NUL all differ', () => {
  const { space, set, stored } = opened();
  space.push([patch(1, { unit: 'kg' })]);
  space.push([patch(2, { unit: null })]);
  space.push([patch(3, { unit: null })]);
  space.push([patch(4, { unit: '' })]);
  space.push([patch(5, { unit: 'a\0b' })]);
  space.push([patch(6, { unit: 'a\0c' })]);
  space.push([patch(7, { unit: 'a\0c' })]);
  expect(set()).toEqual(['unit', 'unit', 'unit', 'unit', 'unit']);
  expect(stored()).toEqual([{ id: 'i1', amount: 10, unit: 'a\0c', size: 1.5 }]);
});

test('patched numbers compare as SQLite does: an integer equals the same real, and a REAL column holding it is left as stored', () => {
  const { space, set, stored } = opened();
  space.push([patch(1, { size: 2 })]);
  space.push([patch(2, { size: 2.0 })]);
  space.push([patch(3, { amount: 10.0, size: -0 })]);
  space.push([patch(4, { size: 0 })]);
  expect(set()).toEqual(['size', 'size']);
  expect(stored()).toEqual([{ id: 'i1', amount: 10, unit: 'KG', size: 0 }]);
});

test('a run of patches ending on the stored values writes nothing for that row', () => {
  const { space, base, set } = opened();
  expect(space.push([patch(1, { unit: 'LBS' }), patch(2, { unit: 'KG' })])?.lmids).toEqual({ a: 2 });
  expect(set()).toEqual([]);
  expect(pulledSince(space, base)).toEqual([]);
});

test("a column's own collation does not hide a change of letter case, whether a patch gives that column alone or with others", () => {
  const tag = sqliteTable('tag', { id: text().primaryKey(), label: text(), n: integer() });
  const storage = cloudStorage('CREATE TABLE tag (id TEXT PRIMARY KEY, label TEXT COLLATE NOCASE, n INTEGER)');
  const space = new Space(storage, [tag]);
  space.mutate((tx) => tx.insert(tag, { id: 't1', label: 'kg', n: 1 }));
  const label = () => storage.sql.exec('SELECT label FROM tag').toArray();
  space.push([{ client: 'a', id: 1, changes: [{ op: 'patch', table: 'tag', row: { id: 't1', label: 'KG' } }] }]);
  expect(label()).toEqual([{ label: 'KG' }]);
  space.push([{ client: 'a', id: 2, changes: [{ op: 'patch', table: 'tag', row: { id: 't1', label: 'Kg', n: 1 } }] }]);
  expect(label()).toEqual([{ label: 'Kg' }]);
});

test('a pushed patch of a deleted row writes nothing, giving one column or several, and the row stays deleted', () => {
  const { space, stored } = opened();
  space.mutate((tx) => tx.delete(item, { id: 'i1' }));
  const base = space.head();
  expect(space.push([patch(1, { unit: 'LBS' }), patch(2, { amount: 1, unit: 'G' })])?.lmids).toEqual({ a: 2 });
  expect(space.push([patch(3, { size: 3 })])?.lmids).toEqual({ a: 3 });
  expect(stored()).toEqual([]);
  expect(pulledSince(space, base)).toEqual([]);
});
