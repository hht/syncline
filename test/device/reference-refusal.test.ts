import { foreignKey, integer, primaryKey, type SQLiteColumnBuilder, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// A foreign key refused for what it references is refused before any table changes: a column added for it would refuse the corrected
// declaration, as a column's storage type cannot change.

const parent = sqliteTable('parent', { id: text().primaryKey(), code: text() });
const child = (column: SQLiteColumnBuilder) => sqliteTable('child', { id: text().primaryKey(), parent_ref: column });
const stored = 'CREATE TABLE child (id TEXT PRIMARY KEY)';

test.for([
  ['another column of a synced table', [parent]],
  ['a table outside the space', []],
] as const)('a foreign key referencing %s: cloud and device both refuse it before adding the column', ([, parents]) => {
  const refused = child(text().references(() => parent.code));
  const device = deviceStorage(stored);
  const cloud = cloudStorage(stored);
  expect(() => new Device(device, [...parents, refused])).toThrow('references parent');
  expect(() => defineTables(cloud, [...parents, refused])).toThrow('references parent');
  const corrected = child(integer());
  expect(() => new Device(device, [corrected])).not.toThrow();
  expect(() => defineTables(cloud, [corrected])).not.toThrow();
});

test('a shared space declaring a foreign key to another column fails opening before adding the column', async () => {
  const storage = deviceStorage(stored);
  const device = new Device(storage, []);
  await expect(device.shared('cabinet', [parent, child(text().references(() => parent.code))], 'admin').opened()).rejects.toThrow(
    'references parent.code, which is not its primary key',
  );
  device.close();
  await new Device(storage, []).shared('cabinet', [parent, child(integer())], 'admin').opened();
});

// SQLite refuses a foreign key listing another number of columns than it references, and a column listed twice would match one parent
// column's value against both: cascades pairing them by position would delete rows referencing other parents.
const pair = sqliteTable('pair', { id: text(), code: text() }, (table) => [primaryKey({ columns: [table.id, table.code] })]);

test.for([
  [
    'fewer columns than it references',
    sqliteTable('child', { id: text().primaryKey(), pair_id: text(), pair_code: text() }, (table) => [
      // Drizzle's types refuse it, but a cast or JavaScript does not
      foreignKey({ columns: [table.pair_id], foreignColumns: [pair.id, pair.code] as never }),
    ]),
    'Foreign key child.pair_id lists 1 column for the 2 it references in pair',
  ],
  [
    'more columns than it references',
    sqliteTable('child', { id: text().primaryKey(), pair_id: text(), pair_code: text() }, (table) => [
      foreignKey({ columns: [table.pair_id, table.pair_code], foreignColumns: [pair.id] as never }),
    ]),
    'Foreign key child.pair_id,pair_code lists 2 columns for the 1 it references in pair',
  ],
  [
    'a column twice',
    sqliteTable('child', { id: text().primaryKey(), pair_id: text(), pair_code: text() }, (table) => [
      foreignKey({ columns: [table.pair_id, table.pair_id], foreignColumns: [pair.id, pair.code] }),
    ]),
    'Foreign key child.pair_id,pair_id lists column pair_id twice',
  ],
] as const)('a foreign key listing %s: cloud and device both refuse it when defining tables', ([, child, message]) => {
  expect(() => defineTables(cloudStorage(), [pair, child])).toThrow(message);
  expect(() => new Device(deviceStorage(), [pair, child])).toThrow(message);
  expect(() => new Device(deviceStorage(), [], { localOnly: [pair, child] })).toThrow(message);
});
