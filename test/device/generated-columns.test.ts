import { expect, test } from 'vitest';
import { Device } from '../support/test-device.ts';
import { createWorkbook, putWorkbook, tables, workbook, write } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';

// A generated column the schema does not declare, in a table the app created: it stays outside sync, a download rebuilding the table
// drops it, and the app can add a VIRTUAL one again outside Syncline, as local writes refuse DDL.

test('a full download in parts drops a generated column the schema does not declare; adding a VIRTUAL one again keeps syncing', async () => {
  const storage = deviceStorage(`${createWorkbook.slice(0, -1)}, loud TEXT AS (upper(note)) VIRTUAL)`);
  const device = new Device(storage, tables);
  const columns = () => storage.sql.exec("SELECT name FROM pragma_table_xinfo('workbook') ORDER BY cid").toArray();
  expect(columns()).toEqual([{ name: 'id' }, { name: 'note' }, { name: 'loud' }, { name: '_extra' }]);
  // Its first part goes to a shadow table, which the last one swaps in
  const parts = [
    { base: null, next: 'n1', patch: [{ op: 'clear' as const }, putWorkbook('w1', 'one')] },
    { base: null, cursor: 'n1', cookie: { version: 1, nonce: 1 }, lmids: {}, patch: [putWorkbook('w2', 'two')] },
  ];
  for (const part of parts) await device.private.receive(part);
  expect(columns()).toEqual([{ name: 'id' }, { name: 'note' }, { name: '_extra' }]);
  storage.sql.exec('ALTER TABLE workbook ADD COLUMN loud TEXT AS (upper(note)) VIRTUAL');
  expect(() => storage.sql.exec('ALTER TABLE workbook ADD COLUMN louder TEXT AS (upper(note)) STORED')).toThrow(
    'cannot add a STORED column',
  );
  await write(device, (tx) => tx.insert(workbook).values({ id: 'w3', note: 'three' }));
  expect(storage.sql.exec('SELECT id, loud FROM workbook ORDER BY id').toArray()).toEqual([
    { id: 'w1', loud: 'ONE' },
    { id: 'w2', loud: 'TWO' },
    { id: 'w3', loud: 'THREE' },
  ]);
  // The upload carries the declared columns only
  expect(device.private.pending().map(({ changes }) => changes)).toEqual([
    [{ op: 'put', table: 'workbook', row: { id: 'w3', note: 'three' } }],
  ]);
  device.close();
  // Opens again with the column
  new Device(storage, tables).close();
});
