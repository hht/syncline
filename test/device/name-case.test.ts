import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { createWorkbook, pulled, tables, workbook, write } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// SQLite table names are case-insensitive (ASCII), so names differing only by case name the same table: declarations refuse them as one
// name, and must use the case a table is stored under.

const crayon = sqliteTable('crayon', { id: text().primaryKey() });
const Crayon = sqliteTable('Crayon', { id: text().primaryKey() });

test('a shared space cannot declare a table another shared space or local-only use holds under another case', () => {
  const device = new Device(deviceStorage(createWorkbook), tables, { owner: 'alice', localOnly: [Crayon] });
  expect(() => device.shared('cabinet', [crayon], 'admin')).toThrow('same name as an existing synced or local-only table: crayon');
  const other = new Device(deviceStorage(createWorkbook), tables, { owner: 'alice' });
  other.shared('cabinet', [crayon], 'admin');
  expect(() => other.shared('extra', [Crayon], 'admin')).toThrow('same name as an existing synced or local-only table: Crayon');
});

test('a declaration must use the case its table is stored under', async () => {
  const storage = deviceStorage(createWorkbook, 'CREATE TABLE Crayon (id TEXT PRIMARY KEY)');
  const refused = 'crayon is stored as Crayon: table names ignore case, so declare the stored name or choose another';
  expect(() => new Device(storage, tables, { owner: 'alice', localOnly: [crayon] })).toThrow(refused);
  const device = new Device(storage, tables, { owner: 'alice' });
  await expect(device.shared('cabinet', [crayon], 'admin').opened()).rejects.toThrow(refused);
  device.close();
  const renamed = deviceStorage(createWorkbook.replace('workbook', 'Workbook'));
  expect(() => new Device(renamed, tables, { owner: 'alice' })).toThrow('workbook is stored as Workbook');
});

test('retired and local-only names that differ from a synced table only by case name that table', () => {
  const storage = deviceStorage(createWorkbook);
  expect(() => new Device(storage, tables, { retired: ['Workbook'] })).toThrow('retired names (workbook)');
  expect(() => new Device(storage, tables, { retired: ['workbook.Note'] })).toThrow('retired names (workbook.note)');
  const Workbook = sqliteTable('Workbook', { id: text().primaryKey() });
  expect(() => new Device(storage, tables, { localOnly: [Workbook] })).toThrow(
    'local-only table has the same name as a synced table: Workbook',
  );
  expect(() => new Device(storage, [...tables, Workbook])).toThrow('Table names workbook and Workbook differ only by case');
});

test.for(['Crayon', 'crayon'])('a table stored as %s is dropped whatever the case it is retired under', async (stored) => {
  // Devices installed before and after a release changing only the case store different names, yet share one retired list
  for (const retired of ['crayon', 'Crayon']) {
    const storage = deviceStorage(createWorkbook);
    const device = new Device(storage, tables, { owner: 'alice' });
    await device.shared('cabinet', [sqliteTable(stored, { id: text().primaryKey() })], 'admin').opened();
    device.close();
    new Device(storage, tables, { owner: 'alice', retired: [retired] }).close();
    expect(storage.sql.exec("SELECT name FROM sqlite_schema WHERE name = 'crayon' COLLATE NOCASE").toArray()).toEqual([]);
    const again = new Device(storage, tables, { owner: 'alice' });
    await again.shared('cabinet', [sqliteTable('project', { id: text().primaryKey() })], 'admin').opened();
    again.close();
  }
});

test('a retired name already dropped does not refuse an app table that later took the name under another case', () => {
  const storage = deviceStorage(createWorkbook, 'CREATE TABLE crayon (id TEXT PRIMARY KEY)');
  expect(() => new Device(storage, tables, { owner: 'alice', retired: ['Crayon'] }).close()).not.toThrow();
});

test.for(['crayon', 'Crayon'])('a shared space cannot declare a retired name (%s)', (name) => {
  const storage = deviceStorage(createWorkbook);
  const device = new Device(storage, tables, { owner: 'alice', retired: ['crayon'] });
  expect(() => device.shared('cabinet', [sqliteTable(name, { id: text().primaryKey() })], 'admin')).toThrow(`retired names (${name})`);
});

test('a shared space that stopped declaring a table dropped outside Syncline leaves a local-only table of the name in another case', async () => {
  const storage = deviceStorage(createWorkbook, 'CREATE TABLE project (id TEXT PRIMARY KEY)');
  const first = new Device(storage, tables, { owner: 'alice' });
  await first.shared('cabinet', [project, Crayon], 'admin').opened();
  first.close();
  storage.sql.exec('DROP TABLE Crayon');
  const device = new Device(storage, tables, { owner: 'alice', localOnly: [crayon] });
  await device.write(async (execute) => execute("INSERT INTO crayon (id) VALUES ('draft')", []));
  await device.shared('cabinet', [project], 'admin').opened();
  expect(storage.sql.exec('SELECT id FROM crayon').toArray()).toEqual([{ id: 'draft' }]);
});

// An owner switch runs before the case of the declared names is checked: what it empties, whose record it drops, and whose partial
// download it discards must be the same tables, whatever the case.
const Item = sqliteTable('Item', { id: text().primaryKey() });
const item = sqliteTable('item', { id: text().primaryKey() });
const ITEM = sqliteTable('ITEM', { id: text().primaryKey() });
const project = sqliteTable('project', { id: text().primaryKey() });
const cookie = { version: 1, nonce: 1 };
const put = (table: string, id: string) => ({ op: 'put', table, key: { id }, row: { id } }) as const;
const clear = { op: 'clear' } as const;
const ids = (storage: ReturnType<typeof deviceStorage>, name: string) =>
  storage.sql
    .exec(`SELECT id FROM ${name} ORDER BY id`)
    .toArray()
    .map(({ id }) => id);

/** A device whose space `drawer` belongs to admin. */
async function withDrawer(...statements: string[]) {
  const storage = deviceStorage(createWorkbook, ...statements);
  const open = () => new Device(storage, tables, { owner: 'alice' });
  const device = open();
  await device.shared('drawer', [crayon], 'admin').opened();
  return { storage, open, device };
}

/** Storage where attic still records `Item`, which the app dropped. */
async function dropped() {
  const { storage, open, device } = await withDrawer();
  await device.shared('attic', [Item], 'admin').opened();
  device.close();
  storage.sql.exec('DROP TABLE Item');
  return { storage, open };
}

/** The same, with cabinet having taken the name under another case. */
async function takenAgain() {
  const { storage, open } = await dropped();
  const reopened = open();
  const cabinet = reopened.shared('cabinet', [item], 'admin');
  await cabinet.opened();
  return { storage, open, device: reopened, cabinet };
}

test('a shared space switching owner and declaring under another case a table another space is downloading leaves that space to download it again', async () => {
  const { open, device } = await withDrawer();
  const cabinet = device.shared('cabinet', [Item], 'admin');
  await cabinet.opened();
  expect(await cabinet.receive({ base: null, next: 'second chunk', patch: [clear, put('Item', 'i1')] })).toBe(true);
  device.close();
  const reopened = open();
  await expect(reopened.shared('drawer', [item], 'public').opened()).rejects.toThrow('item is stored as Item');
  reopened.close();
  // The switch dropped the chunk cabinet staged, so resuming after it would land the later chunks alone
  const again = open().shared('cabinet', [Item], 'admin');
  await again.opened();
  expect(again.staging()).toBe(false);
  expect(again.cookie()).toBe(null);
});

test('a shared space switching owner and declaring under another case a table another space holds leaves none of its rows for the next owner', async () => {
  const { storage, open, device } = await withDrawer();
  const cabinet = device.shared('cabinet', [Item], 'admin');
  await cabinet.opened();
  expect(await cabinet.receive({ base: null, cookie, lmids: {}, patch: [clear, put('Item', 'i1')] })).toBe(true);
  device.close();
  const reopened = open();
  await expect(reopened.shared('drawer', [item], 'public').opened()).rejects.toThrow('item is stored as Item');
  // Cabinet no longer declares the table, so only its record would tell its own switch to wipe it
  await reopened.shared('cabinet', [project], 'public').opened();
  expect(ids(storage, 'Item')).toEqual([]);
});

test('a shared space switching owner wipes a table another space held under another case before', async () => {
  const { storage, open, device, cabinet } = await takenAgain();
  expect(await cabinet.receive({ base: null, cookie, lmids: {}, patch: [clear, put('item', 'i1')] })).toBe(true);
  device.close();
  await expect(open().shared('drawer', [ITEM], 'public').opened()).rejects.toThrow('ITEM is stored as item');
  expect(ids(storage, 'item')).toEqual([]);
});

test.for(['later', 'while it downloads'])(
  'a shared space switching owner %s leaves a download of the table it once declared under another case',
  async (when) => {
    const { storage, open, device, cabinet } = await takenAgain();
    expect(await cabinet.receive({ base: null, next: 'second chunk', patch: [clear, put('item', 'i1')] })).toBe(true);
    let [now, resumed] = [device, cabinet];
    if (when === 'later') {
      device.close();
      now = open();
    }
    await now.shared('attic', [project], 'public').opened();
    if (when === 'later') {
      resumed = now.shared('cabinet', [item], 'admin');
      await resumed.opened();
    }
    expect(resumed.staging()).toBe(true);
    expect(await resumed.receive({ base: null, cursor: 'second chunk', cookie, lmids: {}, patch: [put('item', 'i2')] })).toBe(true);
    expect(ids(storage, 'item')).toEqual(['i1', 'i2']);
  },
);

/** One release keeps `item` for local-only use, holding the row `mine`, and the next retires it. */
async function keptThenRetired(storage: ReturnType<typeof deviceStorage>) {
  const local = new Device(storage, tables, { owner: 'alice', localOnly: [item] });
  await local.write(async (execute) => execute("INSERT INTO item (id) VALUES ('mine')", []));
  local.close();
  new Device(storage, tables, { owner: 'alice', retired: ['item'] }).close();
}

test('retiring a table keeps its local-only rows, though a space once held it under another case and another took it since', async () => {
  const { storage, device } = await takenAgain();
  device.close();
  await keptThenRetired(storage);
  expect(ids(storage, 'item')).toEqual(['mine']);
});

// Releases to v0.20.0 kept a record under each case, as inserted here
test('of a table recorded under two cases, retiring keeps the local-only rows, and an owner switch of one space the download of the other', async () => {
  const { storage, open, device, cabinet } = await takenAgain();
  expect(await cabinet.receive({ base: null, next: 'second chunk', patch: [clear, put('item', 'i1')] })).toBe(true);
  device.close();
  const second = "INSERT INTO _syncline_declared (space, name) VALUES ('attic', 'Item')";
  storage.sql.exec(second);
  const switched = open();
  await switched.shared('attic', [project], 'public').opened();
  const resumed = switched.shared('cabinet', [item], 'admin');
  await resumed.opened();
  expect(await resumed.receive({ base: null, cursor: 'second chunk', cookie, lmids: {}, patch: [put('item', 'i2')] })).toBe(true);
  expect(ids(storage, 'item')).toEqual(['i1', 'i2']);
  switched.close();
  storage.sql.exec("DELETE FROM _syncline_declared WHERE space = 'attic'");
  storage.sql.exec(second);
  await keptThenRetired(storage);
  expect(ids(storage, 'item')).toContain('mine');
});

test('a table turned local-only leaves nothing of a download a space had begun of it under another case', async () => {
  const { storage, device } = await withDrawer();
  await device.shared('attic', [Item], 'admin').receive({ base: null, next: 'more', patch: [clear, put('Item', 'i1')] });
  device.close();
  storage.sql.exec('DROP TABLE Item');
  new Device(storage, tables, { owner: 'alice', localOnly: [item] }).close();
  expect(storage.sql.exec("SELECT name FROM sqlite_schema WHERE name LIKE '%shadow_item'").toArray()).toEqual([]);
});

test('a shared space switching owner and declaring under another case a table of the app leaves its rows', async () => {
  const { storage, open, device } = await withDrawer('CREATE TABLE Item (id TEXT PRIMARY KEY)', "INSERT INTO Item VALUES ('d1')");
  device.close();
  await expect(open().shared('drawer', [item], 'public').opened()).rejects.toThrow('item is stored as Item');
  expect(ids(storage, 'Item')).toEqual(['d1']);
});

test('a declaration must use the case its columns are stored under, on the device and in the cloud', () => {
  const stored = 'CREATE TABLE workbook (id TEXT PRIMARY KEY, Note TEXT)';
  const refused = 'workbook.note is stored as Note: column names ignore case, so declare the stored name or choose another';
  expect(() => new Device(deviceStorage(stored), tables, { owner: 'alice' })).toThrow(refused);
  expect(() => defineTables(cloudStorage(stored), tables)).toThrow(refused);
  const Id = sqliteTable('workbook', { Id: text().primaryKey(), Note: text() });
  expect(() => defineTables(cloudStorage(stored), [Id])).toThrow('workbook.Id is stored as id');
});

test('a shared space cannot be opened under an empty name', () => {
  const device = new Device(deviceStorage(createWorkbook), tables);
  expect(() => device.shared('', [crayon])).toThrow('shared space name must not be empty');
});

// A release that declared a column as Runs stored it so, while a later release may retire it as runs.
const workbookWithRuns = sqliteTable('workbook', { id: text().primaryKey(), note: text(), Runs: integer() });
type Tx = Parameters<Parameters<typeof write>[1]>[0];
const storedRuns = 'CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT, Runs INTEGER)';

test("a column retired under another case than it is stored no longer counts toward its rows' size in the session dropping it", async () => {
  // SQLite refuses to drop an indexed column, so the index covering it goes first, matched under either case.
  const storage = deviceStorage(storedRuns, 'CREATE INDEX "workbook.Runs" ON workbook (Runs)');
  new Device(storage, [workbookWithRuns], { owner: 'alice' }).close();
  const device = new Device(storage, tables, { owner: 'alice', retired: ['workbook.runs'] });
  // A row of exactly the 1,900,000 bytes a row may hold, counted over the columns the table still has.
  const note = 'x'.repeat(1_900_000 - 'w1'.length);
  await write(device, (tx) => tx.insert(workbook).values({ id: 'w1', note }));
  expect(storage.sql.exec("SELECT name FROM pragma_table_info('workbook') WHERE name = 'Runs'").toArray()).toEqual([]);
  expect(device.private.pending().map(({ changes }) => changes)).toEqual([[{ op: 'put', table: 'workbook', row: { id: 'w1', note } }]]);
});

const Tag = sqliteTable('Tag', { id: text().primaryKey() });

test.for([
  {
    retired: 'workbook.runs',
    declared: [workbookWithRuns],
    pending: async (tx: Tx) => {
      await tx.insert(workbookWithRuns).values({ id: 'w1', note: 'mine', Runs: 1 });
    },
  },
  {
    retired: 'tag',
    declared: [workbook, Tag],
    pending: async (tx: Tx) => {
      await tx.insert(workbook).values({ id: 'w1', note: 'mine' });
      await tx.insert(Tag).values({ id: 't1' });
    },
  },
])(
  'a pending write naming $retired, retired under another case, keeps its other changes when replayed after it is gone',
  async ({ retired, declared, pending }) => {
    const space = new Space(cloudStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT)'), tables);
    const storage = deviceStorage(storedRuns);
    const before = new Device(storage, declared, { owner: 'alice' });
    await write(before, pending);
    before.close();
    new Device(storage, tables, { owner: 'alice', retired: [retired] }).close();
    const device = new Device(storage, tables, { owner: 'alice', retired: [retired] });
    space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'theirs' }));
    await device.private.receive(pulled(space, device));
    expect(storage.sql.exec('SELECT id, note FROM workbook ORDER BY id').toArray()).toEqual([
      { id: 'w1', note: 'mine' },
      { id: 'w2', note: 'theirs' },
    ]);
  },
);
