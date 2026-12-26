import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Transaction } from '../../src/cloud/transaction.ts';
import type { Mutation } from '../../src/protocol/messages.ts';
import { ValidationError } from '../../src/tables/validation.ts';
import { cloudStorage } from '../support/test-storage.ts';

// The synced columns of one row total at most 1,900,000 bytes on every cloud write path, as on devices: a server write past it throws
// ValidationError, and a pushed or resubmitted write past it is held, each rolled back; cloud-only columns do not count.

const note = sqliteTable('note', { id: text().primaryKey(), body: text(), extra: text() });
// source is a cloud-only column.
const createNote = 'CREATE TABLE note (id TEXT PRIMARY KEY, body TEXT, extra TEXT, source TEXT)';
const limit = 1_900_000;
/** Text making the synced columns of row n1 (its key, 2 bytes) total `bytes`, in body alone. */
const body = (bytes: number) => 'x'.repeat(bytes - 'n1'.length);

const rowsOf = (cloud: ReturnType<typeof cloudStorage>) =>
  cloud.sql.exec('SELECT id, length(body) AS body, length(extra) AS extra, length(source) AS source FROM note ORDER BY id').toArray();

/** Runs a server write expected to throw ValidationError for the row size, returning its issues; the space must not change. */
function refused(space: Space, cloud: ReturnType<typeof cloudStorage>, write: (tx: Transaction) => void) {
  const [head, before] = [space.head(), rowsOf(cloud)];
  let thrown: unknown;
  try {
    space.mutate(write);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ValidationError);
  expect([space.head(), rowsOf(cloud)]).toEqual([head, before]);
  return (thrown as ValidationError).issues;
}

const issue = (bytes: number) => [
  { path: [], message: `synced columns total ${bytes} bytes, exceeding ${limit}; split into smaller rows` },
];

test('a server insert, update, or upsert writes a row of exactly 1,900,000 bytes and throws ValidationError at one more, unchanged', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note]);
  expect(refused(space, cloud, (tx) => tx.insert(note, { id: 'n1', body: body(limit + 1) }))).toEqual(issue(limit + 1));
  space.mutate((tx) => tx.insert(note, { id: 'n1', body: body(limit) }));
  expect(refused(space, cloud, (tx) => tx.update(note, { id: 'n1', extra: 'y' }))).toEqual(issue(limit + 1));
  expect(refused(space, cloud, (tx) => tx.upsert(note, { id: 'n1', body: body(limit - 1), extra: 'yz' }))).toEqual(issue(limit + 1));
  space.mutate((tx) => tx.upsert(note, { id: 'n1', body: body(limit - 1), extra: 'y' }));
  expect(rowsOf(cloud)).toEqual([{ id: 'n1', body: limit - 3, extra: 1, source: null }]);
});

test('cloud-only columns do not count toward the row size', () => {
  const cloud = cloudStorage(createNote);
  cloud.sql.exec("INSERT INTO note (id, source) VALUES ('n1', ?)", 'y'.repeat(50_000));
  const space = new Space(cloud, [note]);
  space.mutate((tx) => tx.update(note, { id: 'n1', body: body(limit) }));
  expect(rowsOf(cloud)).toEqual([{ id: 'n1', body: limit - 2, extra: null, source: 50_000 }]);
});

const put = (id: number, row: Record<string, string>): Mutation => ({ client: 'c', id, changes: [{ op: 'put', table: 'note', row }] });

test('a pushed write past the row size is held and rolled back, one at the size runs, alone or in a run', () => {
  const cloud = cloudStorage(createNote);
  const held: SynclineEvent[] = [];
  const space = new Space(cloud, [note], { events: (event) => held.push(event) });
  const reason = `Table note row violates schema: : ${issue(limit + 1)[0]?.message}`;
  space.push([put(1, { id: 'n1', body: body(limit + 1) })]);
  expect(held).toEqual([{ type: 'write.held', client: 'c', id: 1, reason }]);
  expect(rowsOf(cloud)).toEqual([]);
  // A run checks its final rows: the second write takes the row past the size.
  space.push([put(2, { id: 'n1', body: body(limit) }), put(3, { id: 'n1', body: body(limit), extra: 'y' })]);
  expect(held.map((event) => 'id' in event && event.id)).toEqual([1, 3]);
  expect(rowsOf(cloud)).toEqual([{ id: 'n1', body: limit - 2, extra: null, source: null }]);
});

test('a resubmitted write past the row size throws and stays held', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note]);
  space.push([put(1, { id: 'n1', body: body(limit + 1) })]);
  expect(() => space.resubmit('c', 1)).toThrow(ValidationError);
  expect(space.held({ limit: 1 }).map(({ id }) => id)).toEqual([1]);
  space.resubmit('c', 1, [{ op: 'put', table: 'note', row: { id: 'n1', body: body(limit) } }]);
  expect(space.held()).toEqual([]);
});

test('a row already past the size, as stored before the limit, can be deleted or shrunk, and any other write reporting it throws', () => {
  const cloud = cloudStorage(createNote);
  cloud.sql.exec("INSERT INTO note (id, body) VALUES ('n1', ?)", body(limit + 10));
  const space = new Space(cloud, [note]);
  expect(refused(space, cloud, (tx) => tx.upsert(note, { id: 'n1' }))).toEqual(issue(limit + 10));
  expect(refused(space, cloud, (tx) => tx.update(note, { id: 'n1', extra: null }))).toEqual(issue(limit + 10));
  // An upsert or an uploaded patch giving what the row holds changes nothing, so nothing is reported.
  expect(space.mutate((tx) => tx.upsert(note, { id: 'n1', extra: null })).patch).toEqual([]);
  space.push([{ client: 'c', id: 1, changes: [{ op: 'patch', table: 'note', row: { id: 'n1', extra: null } }] }]);
  expect(space.held()).toEqual([]);
  // An uploaded insert writes the row it finds, whatever it holds.
  space.push([put(2, { id: 'n1', body: body(limit + 10) })]);
  expect(space.held().map(({ id }) => id)).toEqual([2]);
  space.mutate((tx) => tx.update(note, { id: 'n1', body: body(limit) }));
  space.mutate((tx) => tx.delete(note, { id: 'n1' }));
  expect(rowsOf(cloud)).toEqual([]);
});

test('a shared space server write past the row size throws ValidationError', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note], { shared: { buckets: { all: { note: {} } } } });
  expect(refused(space, cloud, (tx) => tx.insert(note, { id: 'n1', body: body(limit + 1) }))).toEqual(issue(limit + 1));
  space.mutate((tx) => tx.insert(note, { id: 'n1', body: body(limit) }));
});
