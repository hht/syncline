import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { Op } from '../../src/protocol/messages.ts';
import { Device } from '../support/test-device.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Index names on the device: SQLite holds one index per name, ignoring ASCII case, across every table of the database.

const byDay = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
  index('workbook_day').on(table.day),
]);
/** byDay with workbook_day declared again over another column too. */
const widened = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
  index('workbook_day').on(table.day, table.note),
]);
const sheet = sqliteTable('sheet', { id: text().primaryKey(), day: integer() }, (table) => [index('WORKBOOK_DAY').on(table.day)]);
const put = (table: string, id: string): Op => ({ op: 'put', table, key: { id }, row: { id, day: 1 } });
/** A full download in two chunks: the first goes to shadow tables, the second swaps them in. */
const download = (patch: Op[]) => [
  { base: null, next: 'second', patch: [{ op: 'clear' as const }, ...patch] },
  { base: null, cursor: 'second', cookie: { version: 1, nonce: 1 }, lmids: {}, patch: [] },
];
/** Lowercased names of the indexes on the tables. */
const named = (storage: ReturnType<typeof deviceStorage>) =>
  storage.sql
    .exec("SELECT lower(name) AS name FROM sqlite_schema WHERE type = 'index' AND tbl_name IN ('workbook', 'sheet') AND sql IS NOT NULL")
    .toArray()
    .map(({ name }) => String(name))
    .sort();

test('an index declared again under its name over other columns replaces the index stored under that name', () => {
  const storage = deviceStorage();
  new Device(storage, [byDay]).close();
  new Device(storage, [widened]).close();
  const [stored] = storage.sql.exec("SELECT sql FROM sqlite_schema WHERE name = 'workbook_day'").toArray();
  expect(stored?.sql).toBe('CREATE INDEX "workbook_day" ON "workbook" ("day", "note")');
});

test('an index declared again over other columns replaces the index a full download renamed with a generation suffix', async () => {
  const storage = deviceStorage();
  const device = new Device(storage, [byDay]);
  for (const message of download([put('workbook', 'w1')])) await device.private.receive(message);
  device.close();
  new Device(storage, [widened]).close();
  expect(
    storage.sql.exec("SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'workbook' AND sql IS NOT NULL").toArray(),
  ).toEqual([{ sql: 'CREATE INDEX "workbook_day" ON "workbook" ("day", "note")' }]);
});

test('an index declared under a name ending in a number after # stays as stored across opens', () => {
  const storage = deviceStorage();
  const numbered = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
    index('workbook_day').on(table.day),
    index('workbook_day#1').on(table.note),
  ]);
  new Device(storage, [numbered]).close();
  const version = () => storage.sql.exec('PRAGMA schema_version').toArray();
  const before = version();
  new Device(storage, [numbered]).close();
  expect(version()).toEqual(before);
});

test('two declared indexes named alike ignoring case fail opening', () => {
  expect(() => new Device(deviceStorage(), [byDay, sheet])).toThrow(
    'index WORKBOOK_DAY of sheet: workbook declares an index named workbook_day; index names ignore case and each names one index in the database',
  );
});

test('a full download names shadow indexes apart from indexes of other tables whose names differ only by case', async () => {
  const storage = deviceStorage();
  const device = new Device(storage, [byDay]);
  for (const message of download([put('workbook', 'w1')])) await device.private.receive(message);
  // The swap renamed workbook_day to workbook_day#1, which leaves WORKBOOK_DAY free for a shared space's table
  const cabinet = device.shared('cabinet', [sheet], 'admin');
  await cabinet.opened();
  for (const message of download([put('sheet', 's1')])) await cabinet.receive(message);
  expect(storage.sql.exec('SELECT id FROM sheet').toArray()).toEqual([{ id: 's1' }]);
  expect(named(storage)).toEqual(['workbook_day#1', 'workbook_day#2']);
});

const byNote = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
  index('workbook_note').on(table.note),
]);
/** How SQLite runs the query on the device database. */
const plan = (storage: ReturnType<typeof deviceStorage>, query: string) =>
  storage.sql
    .exec(`EXPLAIN QUERY PLAN ${query}`)
    .toArray()
    .map(({ detail }) => String(detail));

test("an index the app created over a declared index's columns under another collation does not stand in for it", () => {
  const storage = deviceStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY NOT NULL, note TEXT, day INTEGER)');
  storage.sql.exec('CREATE INDEX app_note ON workbook (note COLLATE NOCASE)');
  new Device(storage, [byNote]).close();
  expect(plan(storage, "SELECT id FROM workbook WHERE note = 'a'")).toEqual(['SEARCH workbook USING INDEX workbook_note (note=?)']);
});

test('a full download keeps the collation and order of the indexes it copies, beside a declared index over the same columns', async () => {
  const storage = deviceStorage();
  new Device(storage, [byNote]).close();
  storage.sql.exec('CREATE INDEX app_note ON workbook (note COLLATE NOCASE DESC)');
  const device = new Device(storage, [byNote]);
  for (const message of download([put('workbook', 'w1')])) await device.private.receive(message);
  device.close();
  expect(plan(storage, "SELECT id FROM workbook WHERE note = 'a'")).toEqual(['SEARCH workbook USING INDEX workbook_note#1 (note=?)']);
  expect(plan(storage, 'SELECT id FROM workbook ORDER BY note COLLATE NOCASE DESC')).toEqual(['SCAN workbook USING INDEX app_note#1']);
});

test('a declared index over a column with its own collation stays as stored across opens', () => {
  const storage = deviceStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY NOT NULL, note TEXT COLLATE NOCASE, day INTEGER)');
  new Device(storage, [byNote]).close();
  const version = () => storage.sql.exec('PRAGMA schema_version').toArray();
  const before = version();
  new Device(storage, [byNote]).close();
  expect(version()).toEqual(before);
});

test('a full download staged with indexes under other collations and orders resumes after reopening', async () => {
  const storage = deviceStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY NOT NULL, note TEXT COLLATE NOCASE, day INTEGER)');
  storage.sql.exec('CREATE INDEX app_note ON workbook (note COLLATE NOCASE DESC)');
  const device = new Device(storage, [byNote]);
  const chunks = download([put('workbook', 'w1')]);
  for (const message of chunks.slice(0, 1)) await device.private.receive(message);
  device.close();
  const reopened = new Device(storage, [byNote]);
  expect(reopened.private.staging()).toBe(true);
  for (const message of chunks.slice(1)) await reopened.private.receive(message);
  expect(storage.sql.exec('SELECT id FROM workbook').toArray()).toEqual([{ id: 'w1' }]);
});
