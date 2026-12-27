import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { Device } from '../support/test-device.ts';
import { captureReported } from '../support/test-errors.ts';
import { createWorkbook, pulled, tables, workbook, workbooks } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// App triggers on synced tables writing local-only tables: a pending write records its synced rows only, and the triggers fire as the
// device reverts the write and as it replays it, so they alone undo and redo what they wrote.

const mirror = sqliteTable('mirror', { id: text().primaryKey(), note: text() });
const counter = sqliteTable('counter', { name: text().primaryKey(), count: integer() });

/** A device synced with a space holding `w0`, whose app tables `setup` creates; `changes` collects the tables each change notifies. */
async function synced(setup: string[], localOnly: (typeof mirror | typeof counter)[]) {
  const space = new Space(cloudStorage(createWorkbook), tables);
  const storage = deviceStorage(createWorkbook);
  for (const sql of setup) storage.sql.exec(sql);
  const device = new Device(storage, tables, { localOnly });
  const pull = () => device.private.receive(pulled(space, device));
  space.mutate((tx) => tx.insert(workbook, { id: 'w0', note: 'seed' }));
  await pull();
  const changes: string[][] = [];
  device.onChange((changed) => changes.push([...changed].sort()));
  const reopen = () => new Device(storage, tables, { localOnly });
  return { space, storage, device, pull, changes, reopen };
}

const mirroring = [
  'CREATE TABLE mirror (id TEXT PRIMARY KEY, note TEXT)',
  'CREATE TRIGGER inserted AFTER INSERT ON workbook BEGIN INSERT INTO mirror VALUES (NEW.id, NEW.note); END',
  'CREATE TRIGGER updated AFTER UPDATE ON workbook BEGIN UPDATE mirror SET note = NEW.note WHERE id = NEW.id; END',
  'CREATE TRIGGER deleted AFTER DELETE ON workbook BEGIN DELETE FROM mirror WHERE id = OLD.id; END',
];

test('app triggers keeping a local-only table in step with a synced one let the device revert pending writes, which inserted, updated, and deleted rows, landing a pull, opening, and discarding them, notifying the table', async () => {
  const reported = captureReported();
  const { space, storage, device, pull, changes, reopen } = await synced(mirroring, [mirror]);
  const both = () => [
    storage.sql.exec('SELECT id, note FROM mirror ORDER BY id').toArray(),
    workbooks(storage).toSorted((a, b) => a.id.localeCompare(b.id)),
  ];
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'stamp' }));
  await pull();
  await device.write(async (execute) => {
    execute("INSERT INTO workbook (id, note) VALUES ('w9', 'mine')", []);
    execute("UPDATE workbook SET note = 'mine' WHERE id = 'w0'", []);
    execute("DELETE FROM workbook WHERE id = 'w1'", []);
  });
  space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'nail' }));
  changes.length = 0;
  await pull();
  const landed = [
    { id: 'w0', note: 'mine' },
    { id: 'w2', note: 'nail' },
    { id: 'w9', note: 'mine' },
  ];
  expect([both(), changes]).toEqual([[landed, landed], [['mirror', 'workbook']]]);
  device.close();
  const reopened = reopen();
  expect(both()).toEqual([landed, landed]);
  await reopened.private.resync(true);
  const discarded = [
    { id: 'w0', note: 'seed' },
    { id: 'w1', note: 'stamp' },
    { id: 'w2', note: 'nail' },
  ];
  expect([reported, both()]).toEqual([[], [discarded, discarded]]);
});

test('a row an app trigger keeps in step the trigger rebuilds as the device redoes a pending write, without a conflict, overwriting the app change to it', async () => {
  const reported = captureReported();
  const { space, storage, device, pull } = await synced(mirroring, [mirror]);
  await device.write(async (execute) => execute("INSERT INTO workbook (id, note) VALUES ('w9', 'mine')", []));
  await device.write(async (execute) => execute("UPDATE mirror SET note = 'seen' WHERE id = 'w9'", []));
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'stamp' }));
  await pull();
  expect([reported, device.private.pullRequest().refetch, storage.sql.exec("SELECT note FROM mirror WHERE id = 'w9'").toArray()]).toEqual([
    [],
    undefined,
    [{ note: 'mine' }],
  ]);
});

test.for(['AFTER', 'BEFORE'])(
  'app triggers keeping a count %s each change count each row once as the device reverts and redoes pending writes, keeping an app change made between them',
  async (when) => {
    const reported = captureReported();
    const { space, storage, device, pull, reopen } = await synced(
      [
        'CREATE TABLE counter (name TEXT PRIMARY KEY, count INTEGER)',
        "INSERT INTO counter VALUES ('rows', 0)",
        `CREATE TRIGGER counted ${when} INSERT ON workbook BEGIN UPDATE counter SET count = count + 1; END`,
        `CREATE TRIGGER uncounted ${when} DELETE ON workbook BEGIN UPDATE counter SET count = count - 1; END`,
      ],
      [counter],
    );
    const count = () => storage.sql.exec('SELECT count FROM counter').toArray();
    await device.write(async (execute) => execute("INSERT INTO workbook (id, note) VALUES ('w9', 'mine')", []));
    await device.write(async (execute) => execute('UPDATE counter SET count = count + 10', []));
    await device.write(async (execute) => execute("INSERT INTO workbook (id, note) VALUES ('w8', 'mine')", []));
    for (const id of ['w1', 'w2']) {
      space.mutate((tx) => tx.insert(workbook, { id, note: 'stamp' }));
      await pull();
    }
    expect(count()).toEqual([{ count: 15 }]);
    device.close();
    const reopened = reopen();
    expect(count()).toEqual([{ count: 15 }]);
    await reopened.private.resync(true);
    expect([reported, count()]).toEqual([[], [{ count: 13 }]]);
  },
);

test('a pending write the cloud confirms is reverted without a replay, notifying the table its app triggers undid and redid', async () => {
  const { space, device, changes } = await synced(mirroring, [mirror]);
  await device.write(async (execute) => execute("INSERT INTO workbook (id, note) VALUES ('w9', 'mine')", []));
  const poke = space.push(device.private.pending());
  changes.length = 0;
  if (poke) await device.private.receive(poke);
  expect([device.private.pending(), changes]).toEqual([[], [['mirror', 'workbook']]]);
});

test('committing a write whose delete cascades to a referencing synced row notifies the table an app trigger on that row writes', async () => {
  const excerpt = sqliteTable('excerpt', { id: text().primaryKey(), workbook_id: text().references(() => workbook.id) });
  const removed = sqliteTable('removed', { id: text().primaryKey() });
  const createExcerpt = 'CREATE TABLE excerpt (id TEXT PRIMARY KEY, workbook_id TEXT)';
  const space = new Space(cloudStorage(createWorkbook, createExcerpt), [workbook, excerpt]);
  const storage = deviceStorage(createWorkbook, createExcerpt);
  storage.sql.exec('CREATE TABLE removed (id TEXT PRIMARY KEY)');
  storage.sql.exec('CREATE TRIGGER noted AFTER DELETE ON excerpt BEGIN INSERT INTO removed VALUES (OLD.id); END');
  const device = new Device(storage, [workbook, excerpt], { localOnly: [removed] });
  space.mutate((tx) => {
    tx.insert(workbook, { id: 'w1', note: 'stamp' });
    tx.insert(excerpt, { id: 'e1', workbook_id: 'w1' });
  });
  await device.private.receive(pulled(space, device));
  const changes: string[][] = [];
  device.onChange((changed) => changes.push([...changed].sort()));
  await device.write(async (execute) => execute("DELETE FROM workbook WHERE id = 'w1'", []));
  expect([storage.sql.exec('SELECT id FROM removed').toArray(), changes]).toEqual([[{ id: 'e1' }], [['excerpt', 'removed', 'workbook']]]);
});

test('a pull landing without pending writes notifies the table its app triggers write', async () => {
  const { space, pull, changes } = await synced(mirroring, [mirror]);
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'stamp' }));
  await pull();
  expect(changes).toEqual([['mirror', 'workbook']]);
});

/** A database alice closed with a write not uploaded yet. */
async function leftByAlice() {
  const storage = deviceStorage(createWorkbook);
  const alice = new Device(storage, tables, { owner: 'alice' });
  await alice.private.receive({ base: null, cookie: { version: 1, nonce: 1 }, lmids: {}, patch: [] });
  await alice.write(async (execute) => {
    execute("INSERT INTO workbook (id, note) VALUES ('w1', 'mine')", []);
  });
  alice.close();
  return { storage };
}

test('switching the owner discards pending writes without replaying them: an app trigger refusing the replay does not keep the next owner out', async () => {
  const { storage } = await leftByAlice();
  storage.sql.exec('CREATE TABLE audit (id TEXT PRIMARY KEY)');
  storage.sql.exec(
    "CREATE TRIGGER audited AFTER INSERT ON workbook BEGIN INSERT INTO audit VALUES (NEW.id); SELECT RAISE(ROLLBACK, 'refused'); END",
  );
  const bob = new Device(storage, tables, { owner: 'bob', discardPending: true });
  expect([workbooks(storage), bob.private.pendingCount(), bob.private.cookie()]).toEqual([[], 0, null]);
  expect(storage.sql.exec('SELECT id FROM audit').toArray()).toEqual([]);
});

test.for(['the same tables', 'a table added'])(
  'a switch of owner that fails to clear the rows changes nothing for the owner before, who uploads and pulls on from there (%s declared)',
  async (release) => {
    const { storage } = await leftByAlice();
    const internal = ['cookie', 'pending', 'owner', 'declared', 'columns', 'identity'].map((name) => `_syncline_${name}`);
    const contents = () => ['workbook', ...internal].map((name) => storage.sql.exec(`SELECT * FROM ${name}`).toArray());
    const before = contents();
    storage.sql.exec("CREATE TRIGGER kept BEFORE DELETE ON workbook BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const declared = release === 'a table added' ? [...tables, sqliteTable('crayon', { id: text().primaryKey() })] : tables;
    expect(() => new Device(storage, declared, { owner: 'bob', discardPending: true })).toThrow('refused');
    storage.sql.exec('DROP TRIGGER kept');
    expect(contents()).toEqual(before);
    const { private: reopened } = new Device(storage, tables, { owner: 'alice' });
    const { refetch, cookie } = reopened.pullRequest();
    expect([refetch, cookie, reopened.pendingCount()]).toEqual([undefined, { version: 1, nonce: 1 }, 1]);
  },
);

test('a pending write that cannot be read back does not keep out the next owner discarding it', async () => {
  const { storage } = await leftByAlice();
  storage.sql.exec("UPDATE _syncline_pending SET changes = 'broken'");
  expect(() => new Device(storage, tables, { owner: 'alice' })).toThrow();
  const bob = new Device(storage, tables, { owner: 'bob', discardPending: true });
  expect([workbooks(storage), bob.private.pendingCount()]).toEqual([[], 0]);
});
