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
  const project = sqliteTable('project', { id: text().primaryKey() });
  const first = new Device(storage, tables, { owner: 'alice' });
  await first.shared('cabinet', [project, Crayon], 'admin').opened();
  first.close();
  storage.sql.exec('DROP TABLE Crayon');
  const device = new Device(storage, tables, { owner: 'alice', localOnly: [crayon] });
  await device.write(async (execute) => execute("INSERT INTO crayon (id) VALUES ('draft')", []));
  await device.shared('cabinet', [project], 'admin').opened();
  expect(storage.sql.exec('SELECT id FROM crayon').toArray()).toEqual([{ id: 'draft' }]);
});

test('a shared space switching owner and declaring under another case a table another space is downloading leaves that space to download it again', async () => {
  const Item = sqliteTable('Item', { id: text().primaryKey() });
  const storage = deviceStorage(createWorkbook);
  const device = new Device(storage, tables, { owner: 'alice' });
  await device.shared('drawer', [crayon], 'admin').opened();
  const cabinet = device.shared('cabinet', [Item], 'admin');
  await cabinet.opened();
  const first = { op: 'put', table: 'Item', key: { id: 'i1' }, row: { id: 'i1' } } as const;
  expect(await cabinet.receive({ base: null, next: 'second chunk', patch: [{ op: 'clear' }, first] })).toBe(true);
  device.close();
  const reopened = new Device(storage, tables, { owner: 'alice' });
  const item = sqliteTable('item', { id: text().primaryKey() });
  await expect(reopened.shared('drawer', [item], 'public').opened()).rejects.toThrow('item is stored as Item');
  reopened.close();
  // The switch dropped the chunk cabinet staged, so resuming after it would land the later chunks alone
  const again = new Device(storage, tables, { owner: 'alice' }).shared('cabinet', [Item], 'admin');
  await again.opened();
  expect(again.staging()).toBe(false);
  expect(again.cookie()).toBe(null);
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
