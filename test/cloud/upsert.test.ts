import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { unchunked } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A server upsert of a row that exists changes it only when a column it gives differs, compared byte for byte; giving only the key
// still touches the row.

/** Rows written after base (pull delta returned in a single chunk). */
function pushedSince(space: Space, base: ReturnType<Space['head']>) {
  const pulled = space.pull({ cookie: base }, unchunked);
  if (!('cookie' in pulled)) throw new Error('Expected pull to complete in a single chunk');
  return pulled;
}

const tagged = sqliteTable('tagged', { id: integer().primaryKey(), name: text(), stamp: integer().$onUpdateFn(() => 42) });
const createTagged = 'CREATE TABLE tagged (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE, stamp INTEGER)';

/** A space holding tagged rows 1 (stamp) and 2 (doorbell), stamped 0, and the count of rows SQLite changed since. */
function taggedSpace() {
  const storage = cloudStorage(createTagged);
  const space = new Space(storage, [tagged]);
  space.mutate((tx) => {
    tx.insert(tagged, { id: 1, name: 'stamp', stamp: 0 });
    tx.insert(tagged, { id: 2, name: 'doorbell', stamp: 0 });
  });
  const total = () => Number(storage.sql.exec('SELECT total_changes() AS n').toArray()[0]?.n);
  const start = total();
  return { storage, space, base: space.head(), changes: () => total() - start };
}

test('a server upsert whose given columns all match the stored row writes nothing: no version, no change, no $onUpdateFn update', () => {
  const { storage, space, base, changes } = taggedSpace();
  space.mutate((tx) => {
    tx.upsert(tagged, { id: 1, name: 'stamp' });
    tx.upsert(tagged, { id: 2, name: 'doorbell' });
  });
  expect([space.head(), changes()]).toEqual([base, 0]);
  expect(storage.sql.exec('SELECT stamp FROM tagged ORDER BY id').toArray()).toEqual([{ stamp: 0 }, { stamp: 0 }]);
});

test('a server upsert batch commits only the rows whose given columns differ, case included', () => {
  const { space, base } = taggedSpace();
  space.mutate((tx) => {
    tx.upsert(tagged, { id: 1, name: 'stamp' });
    tx.upsert(tagged, { id: 2, name: 'DOORBELL' });
    tx.upsert(tagged, { id: 3, name: 'lid' });
  });
  expect(pushedSince(space, base).patch).toEqual([
    { op: 'put', table: 'tagged', key: { id: 2 }, row: { id: 2, name: 'DOORBELL', stamp: 42 } },
    // Drizzle fills a $onUpdateFn column on insert too when it has no default
    { op: 'put', table: 'tagged', key: { id: 3 }, row: { id: 3, name: 'lid', stamp: 42 } },
  ]);
});

test('a server upsert giving only the key still touches the row, so devices receive it again', () => {
  const { space, base } = taggedSpace();
  space.mutate((tx) => tx.upsert(tagged, { id: 1 }));
  expect(pushedSince(space, base).patch).toEqual([
    { op: 'put', table: 'tagged', key: { id: 1 }, row: { id: 1, name: 'stamp', stamp: 42 } },
  ]);
});

const card = sqliteTable('card', { id: integer().primaryKey(), title: text(), note: text() });

test('a server upsert giving several columns compares them all, NULL included: only a NULL becoming a value or the reverse writes', () => {
  const storage = cloudStorage('CREATE TABLE card (id INTEGER PRIMARY KEY, title TEXT, note TEXT)');
  const space = new Space(storage, [card]);
  space.mutate((tx) => {
    tx.insert(card, { id: 1, title: 'stamp', note: null });
    tx.insert(card, { id: 2, title: 'lid', note: 'box' });
    tx.insert(card, { id: 3, title: 'brick', note: null });
  });
  const base = space.head();
  space.mutate((tx) => {
    tx.upsert(card, { id: 1, title: 'stamp', note: null });
    tx.upsert(card, { id: 2, title: 'lid', note: null });
    tx.upsert(card, { id: 3, title: 'brick', note: 'wall' });
  });
  expect(pushedSince(space, base).patch).toEqual([
    { op: 'put', table: 'card', key: { id: 2 }, row: { id: 2, title: 'lid', note: null } },
    { op: 'put', table: 'card', key: { id: 3 }, row: { id: 3, title: 'brick', note: 'wall' } },
  ]);
});
