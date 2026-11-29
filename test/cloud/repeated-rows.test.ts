import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Change } from '../../src/protocol/messages.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Changes naming one row more than once: the cloud runs puts before deletes, so the row would end depending on that order; devices
// send one change per row, so only a modified client or a resubmit can.

const workbook = sqliteTable('workbook', { id: text().primaryKey(), note: text() });
const createWorkbook = 'CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT)';

test('changes naming one row twice are refused, whichever order they come in: a resubmit throws, a push is held', () => {
  const cloud = cloudStorage(createWorkbook);
  const space = new Space(cloud, [workbook]);
  space.mutate((tx) => tx.insert(workbook, { id: 'w1', note: 'kept' }));
  const named = 'Changes name row workbook {"id":"w1"} more than once';
  const twice: Change[][] = [
    [
      { op: 'del', table: 'workbook', key: { id: 'w1' } },
      { op: 'put', table: 'workbook', row: { id: 'w1', note: 'again' } },
    ],
    [
      { op: 'put', table: 'workbook', row: { id: 'w1', note: 'again' } },
      { op: 'patch', table: 'workbook', row: { id: 'w1', note: 'later' } },
    ],
  ];
  for (const [index, changes] of twice.entries()) {
    expect(space.push([{ client: 'c1', id: index + 1, changes }])).toMatchObject({ held: [{ client: 'c1', id: index + 1 }] });
    expect(() => space.resubmit('c1', index + 1, changes)).toThrow(named);
  }
  space.push([
    {
      client: 'c1',
      id: 3,
      changes: [
        { op: 'put', table: 'workbook', row: { id: 'w2' } },
        { op: 'del', table: 'workbook', key: { id: 'w1' } },
      ],
    },
  ]);
  expect(cloud.sql.exec('SELECT id, note FROM workbook').toArray()).toEqual([{ id: 'w2', note: null }]);
});

test('a write naming one row twice does not join a run, so it is held as it is when pushed alone', () => {
  const cloud = cloudStorage(createWorkbook);
  const space = new Space(cloud, [workbook]);
  const poke = space.push([
    { client: 'c1', id: 1, changes: [{ op: 'put', table: 'workbook', row: { id: 'w1', note: 'first' } }] },
    {
      client: 'c1',
      id: 2,
      changes: [
        { op: 'put', table: 'workbook', row: { id: 'w2', note: 'again' } },
        { op: 'patch', table: 'workbook', row: { id: 'w2', note: 'later' } },
      ],
    },
  ]);
  expect(poke).toMatchObject({ lmids: { c1: 2 }, held: [{ client: 'c1', id: 2 }] });
  expect(cloud.sql.exec('SELECT id, note FROM workbook').toArray()).toEqual([{ id: 'w1', note: 'first' }]);
});
