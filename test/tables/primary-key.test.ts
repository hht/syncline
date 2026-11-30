import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { deviceDefinitions } from '../../src/tables/device-definitions.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// SQLite keeps a column listed twice in PRIMARY KEY once, so the stored key would never match the declared one again.
test('a key column listed twice in primaryKey() throws, on the device and in the cloud, before any table is created', () => {
  const note = sqliteTable('note', { id: text().primaryKey() });
  const twice = sqliteTable('twice', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.a] })]);
  const tables = (storage: { sql: { exec: (sql: string) => { toArray: () => unknown[] } } }) =>
    storage.sql.exec("SELECT name FROM sqlite_schema WHERE type = 'table'").toArray();
  const device = deviceStorage();
  expect(() => device.define(deviceDefinitions([note, twice]))).toThrow('Table twice lists primary key column a more than once');
  expect(tables(device)).toEqual([]);
  const cloud = cloudStorage();
  expect(() => defineTables(cloud, [note, twice])).toThrow('Table twice lists primary key column a more than once');
  expect(tables(cloud)).toEqual([]);
  // A cloud-only table is checked too: only synced tables reach the declaration check.
  expect(() => defineTables(cloudStorage(), [note, twice], [note])).toThrow('Table twice lists primary key column a more than once');
});
