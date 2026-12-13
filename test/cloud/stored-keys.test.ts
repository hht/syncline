import { sql } from 'drizzle-orm';
import { customType, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Poke } from '../../src/protocol/messages.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { unchunked } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A written row is recorded under its key as stored, which the collation of a key column can make differ from the key a write gives:
// devices then receive the one row the cloud holds, and a write that changes nothing records nothing.

const nocase = customType<{ data: string }>({ dataType: () => 'text collate nocase' });
const tag = sqliteTable('tag', { id: nocase().primaryKey(), label: text() });

/** A space holding row kg, and the changes committed since. */
function opened() {
  const storage = cloudStorage('CREATE TABLE tag (id TEXT COLLATE NOCASE PRIMARY KEY, label TEXT)');
  const space = new Space(storage, [tag]);
  space.mutate((tx) => tx.insert(tag, { id: 'kg', label: 'kilogram' }));
  const base = space.head();
  return { storage, space, base, since: () => space.pull({ cookie: base }, unchunked).patch };
}

test('a server upsert and update addressing a row by another letter case record it under its stored key', () => {
  const { space, since } = opened();
  space.mutate((tx) => tx.upsert(tag, { id: 'KG', label: 'kilo' }));
  expect(since()).toEqual([{ op: 'put', table: 'tag', key: { id: 'kg' }, row: { id: 'kg', label: 'kilo' } }]);
  space.mutate((tx) => tx.update(tag, { id: 'Kg', label: 'kilos' }));
  expect(since()).toEqual([{ op: 'put', table: 'tag', key: { id: 'kg' }, row: { id: 'kg', label: 'kilos' } }]);
});

test('server writes that change no row record nothing: an insert of a stored key, an upsert of the stored values, an update of no row', () => {
  const { space, base } = opened();
  space.mutate((tx) => {
    tx.insert(tag, { id: 'KG', label: 'other' });
    tx.upsert(tag, { id: 'kg', label: 'kilogram' });
    tx.update(tag, { id: 'lb', label: 'pound' });
  });
  expect(space.head()).toEqual(base);
});

test('a pushed put and patch addressing a row by another letter case record it under its stored key', () => {
  const { space, since } = opened();
  space.push([{ client: 'a', id: 1, changes: [{ op: 'put', table: 'tag', row: { id: 'KG', label: 'kilo' } }] }]);
  expect(since()).toEqual([{ op: 'put', table: 'tag', key: { id: 'kg' }, row: { id: 'kg', label: 'kilo' } }]);
  space.push([{ client: 'a', id: 2, changes: [{ op: 'patch', table: 'tag', row: { id: 'Kg', label: 'kilos' } }] }]);
  expect(since()).toEqual([{ op: 'put', table: 'tag', key: { id: 'kg' }, row: { id: 'kg', label: 'kilos' } }]);
});

test('a server write whose key is an SQL expression records the row it wrote, though the expression gives another key once it has', () => {
  const counted = sqliteTable('counted', { id: integer().primaryKey(), label: text() });
  const space = new Space(cloudStorage('CREATE TABLE counted (id INTEGER PRIMARY KEY, label TEXT)'), [counted]);
  const next = sql`(SELECT coalesce(max(id), 0) + 1 FROM counted)`;
  const written = (write: Parameters<Space['mutate']>[0]) => space.mutate(write).patch;
  expect(written((tx) => tx.insert(counted, { id: next as never, label: 'first' }))).toEqual([
    { op: 'put', table: 'counted', key: { id: 1 }, row: { id: 1, label: 'first' } },
  ]);
  expect(written((tx) => tx.upsert(counted, { id: next as never, label: 'second' }))).toEqual([
    { op: 'put', table: 'counted', key: { id: 2 }, row: { id: 2, label: 'second' } },
  ]);
});

test('a row a trigger removes as it is written is recorded gone, by a server write and by a push', () => {
  const { storage, space, since } = opened();
  storage.sql.exec("CREATE TRIGGER dropped AFTER UPDATE ON tag WHEN new.label = 'gone' BEGIN DELETE FROM tag WHERE id = new.id; END");
  space.mutate((tx) => tx.insert(tag, { id: 'lb', label: 'pound' }));
  space.mutate((tx) => tx.upsert(tag, { id: 'kg', label: 'gone' }));
  expect(since()).toEqual([
    { op: 'put', table: 'tag', key: { id: 'lb' }, row: { id: 'lb', label: 'pound' } },
    { op: 'del', table: 'tag', key: { id: 'kg' } },
  ]);
  const cookie = space.head();
  space.push([{ client: 'a', id: 1, changes: [{ op: 'patch', table: 'tag', row: { id: 'lb', label: 'gone' } }] }]);
  expect(space.pull({ cookie }, unchunked).patch).toEqual([{ op: 'del', table: 'tag', key: { id: 'lb' } }]);
});

test('a shared row a trigger removes as a write addresses it by another letter case is removed from the devices holding it', () => {
  const storage = cloudStorage('CREATE TABLE tag (id TEXT COLLATE NOCASE PRIMARY KEY, label TEXT)');
  storage.sql.exec("CREATE TRIGGER dropped AFTER UPDATE ON tag WHEN new.label = 'gone' BEGIN DELETE FROM tag WHERE id = new.id; END");
  const space = new Space(storage, [tag], { shared: { buckets: { all: { tag: {} } } } });
  const who = subscribed(['all']);
  space.mutate((tx) => tx.insert(tag, { id: 'kg', label: 'kilogram' }));
  const full = space.pullShared({ cookie: null }, who) as Poke;
  expect(full.patch).toMatchObject([{ op: 'clear' }, { op: 'put', row: { id: 'kg' } }]);
  const resume = { cookie: full.cookie, ...(full.landed === undefined ? {} : { landed: full.landed }) };
  space.mutate((tx) => tx.upsert(tag, { id: 'KG', label: 'gone' }));
  expect(space.pullShared(resume, who)).toMatchObject({ patch: [{ op: 'del', table: 'tag', key: { id: 'kg' } }] });
});
