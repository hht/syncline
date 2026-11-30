import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Device } from '../support/test-device.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Index names on the device: SQLite holds one index per name, ignoring ASCII case, across every table of the database.

const byDay = sqliteTable('workbook', { id: text().primaryKey(), note: text(), day: integer() }, (table) => [
  index('workbook_day').on(table.day),
]);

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
