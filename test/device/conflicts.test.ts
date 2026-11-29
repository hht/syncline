import { drizzle } from 'drizzle-orm/durable-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { captureReported } from '../support/test-errors.ts';
import { createWorkbook, install, pulled, tables, upload, workbook, workbooks, write } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Conflict resolution semantics: last-write-wins per column on the cloud; deletes are not tombstones.

/** Cloud space pre-populated with a settings row and two synced devices. */
async function shared() {
  const cloud = cloudStorage(createWorkbook);
  const space = new Space(cloud, tables);
  space.mutate((tx) => tx.insert(workbook, { id: 'settings', note: 'initial' }));
  const phone = await install(space);
  const tablet = await install(space);
  /** Uploads phone changes first, then tablet changes, returning final state across phone, tablet, and cloud. */
  const settle = async () => {
    await upload(space, phone.device, [phone.device, tablet.device]);
    await upload(space, tablet.device, [phone.device, tablet.device]);
    return [workbooks(phone.storage), workbooks(tablet.storage), workbooks(cloud)];
  };
  return { cloud, space, phone, tablet, settle };
}

test('row deleted on one device and recreated with same primary key on another: latest insert wins, achieving convergence', async () => {
  const { phone, tablet, settle } = await shared();
  await write(phone.device, (tx) => tx.delete(workbook));
  await write(tablet.device, (tx) => tx.delete(workbook));
  await write(tablet.device, (tx) => tx.insert(workbook).values({ id: 'settings', note: 'recreated on tablet' }));
  const recreated = [{ id: 'settings', note: 'recreated on tablet' }];
  expect(await settle()).toEqual([recreated, recreated, recreated]);
});

test('delete followed by insert with same primary key in single transaction recorded as patch: concurrent delete deletes row', async () => {
  const { phone, tablet, settle } = await shared();
  await write(phone.device, (tx) => tx.delete(workbook));
  await write(tablet.device, async (tx) => {
    await tx.delete(workbook);
    await tx.insert(workbook).values({ id: 'settings', note: 'recreated on tablet' });
  });
  expect(await settle()).toEqual([[], [], []]);
});

test('replaying pending write fails CHECK constraint (each device mutates one column): local prediction drops, cloud holds write', async () => {
  const pair = sqliteTable('pair', { id: text().primaryKey(), a: integer(), b: integer() });
  const createPair = 'CREATE TABLE pair (id TEXT PRIMARY KEY, a INTEGER, b INTEGER, CHECK (coalesce(a, 0) + coalesce(b, 0) <= 10))';
  const cloud = cloudStorage(createPair);
  const space = new Space(cloud, [pair]);
  space.mutate((tx) => tx.insert(pair, { id: 'p', a: 0, b: 0 }));
  const phone = await install(space, [pair], [createPair]);
  const tablet = await install(space, [pair], [createPair]);
  const devices = [phone.device, tablet.device];
  await write(phone.device, (tx) => tx.update(pair).set({ a: 8 }));
  await write(tablet.device, (tx) => tx.update(pair).set({ b: 5 }));
  await upload(space, tablet.device, devices);
  const rows = (storage: Parameters<typeof drizzle>[0]) => drizzle(storage).select().from(pair).all();
  expect(rows(phone.storage)).toEqual([{ id: 'p', a: 0, b: 5 }]);
  expect(phone.device.private.pending()).toHaveLength(1);

  await upload(space, phone.device, devices);
  expect(space.held()).toHaveLength(1);
  for (const { device, storage } of [phone, tablet]) {
    expect(device.private.pending()).toEqual([]);
    expect(rows(storage)).toEqual(rows(cloud));
  }
});

test('local row differs from pending changeset (out-of-band table modification) causing revert failure: refetches full snapshot', async () => {
  const { space, phone, tablet, settle } = await shared();
  await write(phone.device, (tx) => tx.insert(workbook).values({ id: 'w2', note: 'added on phone' }));
  phone.storage.sql.exec("DELETE FROM workbook WHERE id = 'w2'");
  await write(tablet.device, (tx) => tx.update(workbook).set({ note: 'modified on tablet' }));
  const reported = captureReported();
  const [, , cloud] = await settle();
  expect(reported).toHaveLength(1);
  expect(phone.device.private.pullRequest()).toMatchObject({ refetch: true });
  await phone.device.private.receive(pulled(space, phone.device));
  expect(workbooks(phone.storage)).toEqual(cloud);
  expect(phone.device.private.pending()).toEqual([]);
  expect(reported).toHaveLength(1);
});

test('a refetch a failed revert asked for survives an empty pull answer landing after it, and lands with the next pull', async () => {
  const { cloud, space, phone, tablet } = await shared();
  await write(phone.device, (tx) => tx.insert(workbook).values({ id: 'w2', note: 'added on phone' }));
  phone.storage.sql.exec("DELETE FROM workbook WHERE id = 'w2'");
  const reported = captureReported();
  // A pull sent before the tablet's write: its answer has nothing new and confirms nothing.
  const late = pulled(space, phone.device);
  expect(late.patch).toEqual([]);
  await write(tablet.device, (tx) => tx.update(workbook).set({ note: 'modified on tablet' }));
  const poke = space.push(tablet.device.private.pending());
  if (!poke) throw new Error('expected a poke');
  // Heard live while that pull is out: reverting the phone's write fails, which asks for a refetch.
  expect(await phone.device.private.notified(poke, true)).toBe(true);
  expect(reported).toHaveLength(1);
  expect(phone.device.private.pullRequest()).toMatchObject({ refetch: true });
  await phone.device.private.receive(late);
  expect(phone.device.private.pullRequest()).toMatchObject({ refetch: true });
  expect(phone.device.private.behind()).toBe(true);
  await phone.device.private.receive(pulled(space, phone.device));
  // The refetch lands the tablet's write, and the phone's pending write replays on top.
  expect(workbooks(phone.storage)).toEqual([...workbooks(cloud), { id: 'w2', note: 'added on phone' }]);
  expect(phone.device.private.pullRequest()).not.toHaveProperty('refetch');
});
