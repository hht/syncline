import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Poke } from '../../src/protocol/messages.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A bucket holds the rows whose bucket columns equal its parameters byte for byte, as their bucket IDs do, whatever collation a column of
// a table the integrator created has: a pull scanning a bucket sends no row of another.
// @see https://sqlite.org/datatype3.html#assigning_collating_sequences_from_sql

test('a full pull of a bucket sends only the rows whose bucket column equals its parameter byte for byte', () => {
  const note = sqliteTable('note', { id: text().primaryKey(), owner: text(), done: text() });
  const storage = cloudStorage();
  storage.sql.exec('CREATE TABLE note (id TEXT PRIMARY KEY, owner TEXT COLLATE NOCASE, done TEXT) WITHOUT ROWID');
  for (const where of [undefined, "done = 'no'"]) {
    storage.sql.exec('DELETE FROM note');
    const rule = { note: { by: ['owner'], ...(where === undefined ? {} : { where }) } };
    const space = new Space(storage, [note], { shared: { buckets: { own: rule } } });
    space.mutate((tx) => {
      tx.insert(note, { id: 'n1', owner: 'alice', done: 'no' });
      tx.insert(note, { id: 'n2', owner: 'ALICE', done: 'no' });
    });
    const full = space.pullShared({ cookie: null }, subscribed(['own', 'alice'])) as Poke;
    expect({ where, rows: full.patch.flatMap((change) => (change.op === 'put' ? [change.key] : [])) }).toEqual({
      where,
      rows: [{ id: 'n1' }],
    });
  }
});

// A lane names each bucket column as the rule's index holds it, so SQLite scans the lane through that index.
// @see https://sqlite.org/partialindex.html#queries_using_partial_indexes
test('a lane compares each bucket column byte for byte, beside the rule filter', () => {
  const note = sqliteTable('note', { id: text().primaryKey(), org: text(), owner: text() });
  const buckets = new Buckets([note], { own: { note: { by: ['org', 'owner'], where: 'owner IS NOT NULL' } } });
  expect(buckets.lanes('note', ['["own","a","b"]']).map(({ where }) => where)).toEqual([
    '(owner IS NOT NULL\n) AND "org" COLLATE BINARY = ? AND "owner" COLLATE BINARY = ?',
  ]);
});
