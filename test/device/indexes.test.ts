import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { Op } from '../../src/protocol/messages.ts';
import { Device } from '../support/test-device.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Index names on the device: SQLite holds one index per name, ignoring ASCII case, across every table of the database.

const byDay = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
  index('workbook_day').on(table.day),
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
  const widened = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
    index('workbook_day').on(table.day, table.note),
  ]);
  new Device(storage, [widened]).close();
  const [stored] = storage.sql.exec("SELECT sql FROM sqlite_schema WHERE name = 'workbook_day'").toArray();
  expect(stored?.sql).toBe('CREATE INDEX "workbook_day" ON "workbook" ("day", "note")');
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
