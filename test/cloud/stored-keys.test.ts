import { sql } from 'drizzle-orm';
import { customType, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Poke } from '../../src/protocol/messages.ts';
import { ValidationError } from '../../src/tables/validation.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { unchunked } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A written row is recorded under the key the write gave, which synced keys, compared byte for byte, store as given; a write that changes
// nothing records nothing.

const tag = sqliteTable('tag', { id: text().primaryKey(), label: text() });

/** A space holding row kg, its storage, and the changes committed since. */
function opened() {
  const storage = cloudStorage('CREATE TABLE tag (id TEXT PRIMARY KEY, label TEXT)');
  const space = new Space(storage, [tag]);
  space.mutate((tx) => tx.insert(tag, { id: 'kg', label: 'kilogram' }));
  const base = space.head();
  return { storage, space, base, since: () => space.pull({ cookie: base }, unchunked).patch };
}

// A table an integrator created need not be STRICT, nor WITHOUT ROWID, so SQLite could convert a value to the column's affinity on the way
// in. A pushed value has passed the protocol's parsing, which refuses what JSON cannot hold and text that is not well formed.
// @see https://sqlite.org/datatype3.html#type_affinity
// @see https://sqlite.org/lang_createtable.html#rowid
test('a server write and a push record their key as stored, whatever the value, or are refused', () => {
  const columns = { INTEGER: () => integer(), REAL: () => real(), TEXT: () => text() };
  const values = {
    INTEGER: [5, -0, 2 ** 53 - 1, '5', 5.5, Number.NaN, Number.POSITIVE_INFINITY],
    REAL: [2, 0.1, -0, '2', Number.NaN, Number.NEGATIVE_INFINITY],
    TEXT: ['Kg', '', 'a\0b', '\ud800', 5],
  };
  const outcome = (type: keyof typeof values, id: unknown, rowid: boolean, by: 'mutate' | 'push') => {
    const keyed = sqliteTable('keyed', { id: columns[type]().primaryKey(), label: text() });
    const storage = cloudStorage();
    storage.sql.exec(`CREATE TABLE keyed (id ${type} PRIMARY KEY, label TEXT)${rowid ? '' : ' WITHOUT ROWID'}`);
    const space = new Space(storage, [keyed]);
    const base = space.head();
    try {
      if (by === 'mutate') space.mutate((tx) => tx.upsert(keyed, { id: id as never, label: 'x' }));
      else space.push([{ client: 'c', id: 1, changes: [{ op: 'put', table: 'keyed', row: { id: id as never, label: 'x' } }] }]);
    } catch (error) {
      return by === 'mutate' && error instanceof ValidationError ? 'refused' : `threw ${String(error)}`;
    }
    const [stored] = storage.sql.exec('SELECT id, typeof(id) AS type FROM keyed').toArray();
    if (!stored) return 'refused';
    expect(JSON.stringify(space.pull({ cookie: base }, unchunked).patch)).toBe(
      JSON.stringify([{ op: 'put', table: 'keyed', key: { id: stored.id }, row: { id: stored.id, label: 'x' } }]),
    );
    return String(stored.type);
  };
  for (const rowid of [false, true]) {
    const by = (way: 'mutate' | 'push') =>
      Object.entries(values).flatMap(([type, given]) =>
        given
          .filter((id) => way === 'mutate' || (typeof id === 'string' ? id.isWellFormed() : Number.isFinite(id)))
          .map((id) => outcome(type as keyof typeof values, id, rowid, way)),
      );
    expect({ rowid, mutate: by('mutate'), push: by('push') }).toEqual({
      rowid,
      mutate: [
        ...['integer', 'integer', 'integer', 'refused', 'refused', 'refused', 'refused'],
        ...['real', 'real', 'real', 'refused', 'refused', 'refused'],
        ...['text', 'text', 'text', 'refused', 'refused'],
      ],
      push: [
        ...['integer', 'integer', 'integer', 'refused', 'refused'],
        ...['real', 'real', 'real', 'refused'],
        ...['text', 'text', 'text', 'refused'],
      ],
    });
  }
});

test('server writes that change no row record nothing: an insert of a stored key, an upsert of the stored values, an update of no row', () => {
  const { space, base } = opened();
  space.mutate((tx) => {
    tx.insert(tag, { id: 'kg', label: 'other' });
    tx.upsert(tag, { id: 'kg', label: 'kilogram' });
    tx.update(tag, { id: 'lb', label: 'pound' });
  });
  expect(space.head()).toEqual(base);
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

// Drizzle maps a key value through its column before binding it, and a boolean column maps any object, an SQL expression too, to 1.
test('a server write whose key is an SQL expression on a mapped column records the row it wrote', () => {
  const flagged = sqliteTable('flagged', { flag: integer({ mode: 'boolean' }).primaryKey(), label: text() });
  const space = new Space(cloudStorage('CREATE TABLE flagged (flag INTEGER PRIMARY KEY, label TEXT)'), [flagged]);
  expect(space.mutate((tx) => tx.upsert(flagged, { flag: sql`0` as never, label: 'off' })).patch).toEqual([
    { op: 'put', table: 'flagged', key: { flag: 0 }, row: { flag: 0, label: 'off' } },
  ]);
});

test('a server write whose key column maps it to an SQL expression records the row it wrote', () => {
  const lowered = customType<{ data: string }>({ dataType: () => 'text', toDriver: (value) => sql`lower(${value})` });
  const named = sqliteTable('named', { id: lowered().primaryKey(), label: text() });
  const space = new Space(cloudStorage('CREATE TABLE named (id TEXT PRIMARY KEY, label TEXT)'), [named]);
  expect(space.mutate((tx) => tx.upsert(named, { id: 'ABC', label: 'x' })).patch).toEqual([
    { op: 'put', table: 'named', key: { id: 'abc' }, row: { id: 'abc', label: 'x' } },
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

test('a shared row a trigger removes as it is written is removed from the devices holding it', () => {
  const { storage } = opened();
  const space = new Space(storage, [tag], { shared: { buckets: { all: { tag: {} } } } });
  storage.sql.exec("CREATE TRIGGER dropped AFTER UPDATE ON tag WHEN new.label = 'gone' BEGIN DELETE FROM tag WHERE id = new.id; END");
  const who = subscribed(['all']);
  const full = space.pullShared({ cookie: null }, who) as Poke;
  expect(full.patch).toMatchObject([{ op: 'clear' }, { op: 'put', row: { id: 'kg' } }]);
  const resume = { cookie: full.cookie, ...(full.landed === undefined ? {} : { landed: full.landed }) };
  space.mutate((tx) => tx.upsert(tag, { id: 'kg', label: 'gone' }));
  expect(space.pullShared(resume, who)).toMatchObject({ patch: [{ op: 'del', table: 'tag', key: { id: 'kg' } }] });
});

// changes() keeps counting the last write through the statements after it, a patch's read included.
test('a pushed patch of several columns changing nothing, after a write in the same push, records only the write', () => {
  const item = sqliteTable('item', { id: text().primaryKey(), a: text(), b: text() });
  const space = new Space(cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY, a TEXT, b TEXT)'), [item]);
  space.mutate((tx) => tx.insert(item, { id: 'y', a: 's', b: 's' }));
  const cookie = space.head();
  space.push([
    {
      client: 'c',
      id: 1,
      changes: [
        { op: 'put', table: 'item', row: { id: 'x', a: '1', b: '1' } },
        { op: 'patch', table: 'item', row: { id: 'y', a: 's', b: 's' } },
      ],
    },
  ]);
  expect(space.pull({ cookie }, unchunked).patch).toEqual([
    { op: 'put', table: 'item', key: { id: 'x' }, row: { id: 'x', a: '1', b: '1' } },
  ]);
});
