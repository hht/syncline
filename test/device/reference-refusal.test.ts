import { integer, type SQLiteColumnBuilder, sqliteTable, text } from 'drizzle-orm/sqlite-core';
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
