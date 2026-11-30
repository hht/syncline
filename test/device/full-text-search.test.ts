import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { Device } from '../support/test-device.ts';
import { captureReported } from '../support/test-errors.ts';
import { createWorkbook, pulled, tables, workbook } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// An FTS5 index the app keeps over a synced table with the triggers SQLite documents for external content tables: the index writes its
// shadow tables, which local writes accept, and stays consistent as the device lands, reverts, and replays rows.
// @see https://sqlite.org/fts5.html#external_content_tables

const indexing = [
  "CREATE VIRTUAL TABLE search USING fts5(note, content='workbook', content_rowid='rowid')",
  'CREATE TRIGGER indexed AFTER INSERT ON workbook BEGIN INSERT INTO search (rowid, note) VALUES (NEW.rowid, NEW.note); END',
  "CREATE TRIGGER unindexed AFTER DELETE ON workbook BEGIN INSERT INTO search (search, rowid, note) VALUES ('delete', OLD.rowid, OLD.note); END",
  `CREATE TRIGGER reindexed AFTER UPDATE ON workbook BEGIN
     INSERT INTO search (search, rowid, note) VALUES ('delete', OLD.rowid, OLD.note);
     INSERT INTO search (rowid, note) VALUES (NEW.rowid, NEW.note);
   END`,
];

test('an FTS5 index app triggers keep over a synced table accepts local writes and stays consistent landing a pull, opening, and discarding them', async () => {
  const reported = captureReported();
  const space = new Space(cloudStorage(createWorkbook), tables);
  const storage = deviceStorage(createWorkbook);
  for (const sql of indexing) storage.sql.exec(sql);
  const device = new Device(storage, tables);
  const pull = () => device.private.receive(pulled(space, device));
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'stamp' }));
  await pull();
  const found = (word: string) => {
    storage.sql.exec("INSERT INTO search (search) VALUES ('integrity-check')");
    return storage.sql
      .exec('SELECT workbook.id FROM search JOIN workbook ON workbook.rowid = search.rowid WHERE search MATCH ? ORDER BY workbook.id', word)
      .toArray()
      .map(({ id }) => id);
  };
  await device.write(async (execute) => {
    execute("INSERT INTO workbook (id, note) VALUES ('w9', 'brick')", []);
    execute("UPDATE workbook SET note = 'brick' WHERE id = 'w1'", []);
  });
  space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'stamp' }));
  await pull();
  expect([found('brick'), found('stamp')]).toEqual([['w1', 'w9'], ['w2']]);
  device.close();
  const reopened = new Device(storage, tables);
  expect([found('brick'), found('stamp')]).toEqual([['w1', 'w9'], ['w2']]);
  await reopened.private.resync(true);
  expect([reported, found('brick'), found('stamp')]).toEqual([[], [], ['w1', 'w2']]);
});

test('a local write cannot change an FTS5 index shadow table directly', async () => {
  const storage = deviceStorage(createWorkbook);
  for (const sql of indexing) storage.sql.exec(sql);
  const device = new Device(storage, tables);
  await expect(device.write(async (execute) => execute('DELETE FROM search_data', []))).rejects.toThrow('may not be modified');
});
