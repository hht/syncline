import { eq } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { cloudTables } from '../../src/tables/cloud-tables.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { write } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Only foreign keys between synced tables cascade, a changed key deleting the row it was: a local-only or cloud-only table's rows stay
// when the row they reference goes, as do those of a synced table whose cloud table alone declares the foreign key.

const parent = sqliteTable('parent', { id: text().primaryKey() });
const note = sqliteTable('note', { id: text().primaryKey(), parent: text().references(() => parent.id, { onDelete: 'cascade' }) });

test('changing a synced key on a device deletes the synced rows referencing it, but those the same write points at the new key', async () => {
  const child = sqliteTable('child', { id: text().primaryKey(), parent: text().references(() => parent.id, { onUpdate: 'cascade' }) });
  const storage = deviceStorage();
  const device = new Device(storage, [parent, child]);
  await write(device, async (tx) => {
    await tx.insert(parent).values([{ id: 'p' }, { id: 'q' }]);
    await tx.insert(child).values([
      { id: 'c1', parent: 'p' },
      { id: 'c2', parent: 'q' },
    ]);
  });
  await write(device, async (tx) => {
    await tx.update(parent).set({ id: 'p2' }).where(eq(parent.id, 'p'));
    await tx.update(parent).set({ id: 'q2' }).where(eq(parent.id, 'q'));
    await tx.update(child).set({ parent: 'q2' }).where(eq(child.id, 'c2'));
  });
  expect(storage.sql.exec('SELECT id, parent FROM child').toArray()).toEqual([{ id: 'c2', parent: 'q2' }]);
  device.close();
});

test('deleting a synced row leaves the rows of a local-only table referencing it', async () => {
  const storage = deviceStorage();
  const device = new Device(storage, [parent], { localOnly: [note] });
  await write(device, async (tx) => {
    await tx.insert(parent).values({ id: 'p' });
    await tx.insert(note).values({ id: 'n', parent: 'p' });
  });
  await write(device, (tx) => tx.delete(parent).where(eq(parent.id, 'p')));
  expect(storage.sql.exec('SELECT id FROM parent').toArray()).toEqual([]);
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([{ id: 'n' }]);
  device.close();
});

test('deleting a synced row leaves the rows of a cloud-only table referencing it', () => {
  const storage = cloudStorage();
  defineTables(storage, [parent, note], [parent]);
  const space = new Space(storage, [parent]);
  space.mutate((tx) => tx.insert(parent, { id: 'p' }));
  storage.sql.exec("INSERT INTO note (id, parent) VALUES ('n', 'p')");
  space.push([{ client: 'c', id: 1, changes: [{ op: 'del', table: 'parent', key: { id: 'p' } }] }]);
  expect(storage.sql.exec('SELECT id FROM parent').toArray()).toEqual([]);
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([{ id: 'n' }]);
});

test('deleting a synced row leaves the rows referencing it through a foreign key only the cloud table replacing their table declares', () => {
  const plain = sqliteTable('note', { id: text().primaryKey(), parent: text() });
  const storage = cloudStorage();
  defineTables(storage, cloudTables([parent, plain], [note]), [parent, plain]);
  const space = new Space(storage, [parent, plain]);
  space.mutate((tx) => tx.insert(parent, { id: 'p' }));
  space.mutate((tx) => tx.insert(plain, { id: 'n', parent: 'p' }));
  space.push([{ client: 'c', id: 1, changes: [{ op: 'del', table: 'parent', key: { id: 'p' } }] }]);
  expect(storage.sql.exec('SELECT id FROM parent').toArray()).toEqual([]);
  expect(storage.sql.exec('SELECT id FROM note').toArray()).toEqual([{ id: 'n' }]);
});
