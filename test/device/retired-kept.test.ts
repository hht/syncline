import { eq } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Device, round, Space } from '../support/test-checksum.ts';
import { captureReported } from '../support/test-errors.ts';
import { pulled, write } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage, failOnce, injectedError } from '../support/test-storage.ts';

// A retired column that an object of the app's own (view, trigger, partial or expression index) still references cannot be dropped:
// opening keeps it, untouched and no longer synced, instead of failing on every open.

const workbookWithRuns = sqliteTable('workbook', { id: text().primaryKey(), note: text(), runs: integer().default(0) });
const workbook = sqliteTable('workbook', { id: text().primaryKey(), note: text() });
const tag = sqliteTable('tag', { id: text().primaryKey(), name: text() });
const createWorkbook = 'CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT, runs INTEGER DEFAULT 0)';
const createTag = 'CREATE TABLE tag (id TEXT PRIMARY KEY, name TEXT)';
const retired = ['workbook.runs'];

const blockers = {
  view: 'CREATE VIEW counted AS SELECT id, runs FROM workbook',
  trigger: 'CREATE TRIGGER counted AFTER UPDATE ON workbook BEGIN UPDATE workbook SET note = new.runs WHERE 0; END',
  'partial index': 'CREATE INDEX counted ON workbook (note) WHERE runs > 0',
  'expression index': 'CREATE INDEX counted ON workbook (runs + 1)',
};

/** A device synced with w1 (runs 3) before the releases retiring runs; `blocker` is the app's object referencing runs. */
async function synced(blocker: string) {
  const cloud = cloudStorage(createWorkbook, createTag);
  const before = new Space(cloud, [workbookWithRuns, tag]);
  before.mutate((tx) => tx.insert(workbookWithRuns, { id: 'w1', note: 'stamp', runs: 3 }));
  const storage = deviceStorage();
  const device = new Device(storage, [workbookWithRuns, tag]);
  await device.private.receive(pulled(before, device));
  device.close();
  storage.sql.exec(blocker);
  return { cloud, storage };
}

/** The cloud's release retiring runs too. */
const retiring = (cloud: ReturnType<typeof cloudStorage>) => new Space(cloud, [workbook, tag], { retired });

const runsOf = (storage: ReturnType<typeof deviceStorage>) => storage.sql.exec('SELECT id, runs FROM workbook ORDER BY id').toArray();

test.for(Object.entries(blockers))(
  'a retired column an app %s references stays, its values untouched, reported on the first open only',
  async ([, blocker]) => {
    const { storage } = await synced(blocker);
    const reported = captureReported();
    new Device(storage, [workbook, tag], { retired }).close();
    expect(runsOf(storage)).toEqual([{ id: 'w1', runs: 3 }]);
    expect(reported).toEqual([expect.stringMatching(/workbook\.runs .*counted/)]);
    new Device(storage, [workbook, tag], { retired }).close();
    expect(reported).toHaveLength(1);
  },
);

test('a kept retired column with a default fills new rows with it, and checksums still match: they leave the column out', async () => {
  const { storage, cloud } = await synced(blockers.view);
  const space = retiring(cloud);
  captureReported();
  const device = new Device(storage, [workbook, tag], { retired });
  space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'lid' }));
  await device.private.receive(pulled(space, device));
  expect(runsOf(storage)).toEqual([
    { id: 'w1', runs: 3 },
    { id: 'w2', runs: 0 },
  ]);
  expect(await round(space, device, 100)).toEqual([true]);
});

test('an app trigger writing the kept column again leaves checksums matching and uploads nothing of it', async () => {
  const blocker =
    'CREATE TRIGGER counted AFTER UPDATE OF note ON workbook BEGIN UPDATE workbook SET runs = 7 WHERE id = new.id AND runs IS NOT 7; END';
  const { storage, cloud } = await synced(blocker);
  const space = retiring(cloud);
  captureReported();
  const device = new Device(storage, [workbook, tag], { retired });
  space.mutate((tx) => tx.update(workbook, { id: 'w1', note: 'box' }));
  await device.private.receive(pulled(space, device));
  expect(runsOf(storage)).toEqual([{ id: 'w1', runs: 7 }]);
  expect(await round(space, device, 100)).toEqual([true]);
  await write(device, (tx) => tx.update(workbook).set({ note: 'lid' }).where(eq(workbook.id, 'w1')));
  expect(device.private.pending().map(({ changes }) => changes)).toEqual([
    [{ op: 'patch', table: 'workbook', row: { id: 'w1', note: 'lid' } }],
  ]);
});

test('keeping the column writes nothing: a blocking trigger that writes another synced table creates no pending write', async () => {
  const blocker = 'CREATE TRIGGER counted AFTER UPDATE OF runs ON workbook BEGIN INSERT INTO tag VALUES (new.id, new.runs); END';
  const { storage } = await synced(blocker);
  captureReported();
  const device = new Device(storage, [workbook, tag], { retired });
  expect(device.private.pending()).toEqual([]);
  expect(storage.sql.exec('SELECT count(*) AS n FROM tag').toArray()).toEqual([{ n: 0 }]);
});

test('a transient failure dropping the column fails the open as before, and the next open drops it', async () => {
  const { storage } = await synced('SELECT 1');
  failOnce(storage, 'ALTER TABLE "workbook" DROP COLUMN');
  expect(() => new Device(storage, [workbook, tag], { retired })).toThrow(injectedError);
  expect(runsOf(storage)).toEqual([{ id: 'w1', runs: 3 }]);
  new Device(storage, [workbook, tag], { retired }).close();
  expect(storage.sql.exec('SELECT id, note FROM workbook').toArray()).toEqual([{ id: 'w1', note: 'stamp' }]);
});

test('an open falling back after pending writes fail to revert reports the kept column once', async () => {
  const { storage } = await synced(blockers.view);
  const device = new Device(storage, [workbookWithRuns, tag]);
  await write(device, (tx) => tx.insert(workbookWithRuns).values({ id: 'w9' }));
  device.close();
  storage.sql.exec("UPDATE workbook SET note = 'outside' WHERE id = 'w9'");
  const reported = captureReported();
  new Device(storage, [workbook, tag], { retired }).close();
  expect(reported).toEqual([expect.stringContaining('revert failed'), expect.stringMatching(/workbook\.runs .*counted/)]);
});

test('a column the app retires before the cloud does comes back in _extra and still counts in checksums, as the cloud still sends it', async () => {
  const space = new Space(cloudStorage(createWorkbook, createTag), [workbookWithRuns, tag]);
  space.mutate((tx) => tx.insert(workbookWithRuns, { id: 'w1', note: 'stamp', runs: 3 }));
  const storage = deviceStorage();
  const device = new Device(storage, [workbook, tag], { retired });
  await device.private.receive(pulled(space, device));
  expect(storage.sql.exec('SELECT id, _extra FROM workbook').toArray()).toEqual([{ id: 'w1', _extra: '{"runs":3}' }]);
  expect(await round(space, device, 100)).toEqual([true]);
});

test('an open whose rollback of the refused drop fails keeps nothing of it: the next open keeps the column and reports it', async () => {
  const { storage } = await synced(blockers.view);
  const reported = captureReported();
  failOnce(storage, 'ROLLBACK TO syncline_retire');
  expect(() => new Device(storage, [workbook, tag], { retired })).toThrow(/counted/);
  expect(reported).toEqual([]);
  new Device(storage, [workbook, tag], { retired }).close();
  expect(runsOf(storage)).toEqual([{ id: 'w1', runs: 3 }]);
  expect(reported).toEqual([expect.stringMatching(/workbook\.runs .*counted/)]);
});
