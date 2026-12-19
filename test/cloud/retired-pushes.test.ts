import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Mutation } from '../../src/protocol/messages.ts';
import { workbook } from '../support/test-schema.ts';
import { cloudStorage } from '../support/test-storage.ts';
import { createTag, createWorkbook } from './test-evolution.ts';

// Pushed writes touching retired tables and columns: the cloud drops those values, reports them, and runs the rest; a patch left with
// only its key writes nothing.

test('pushed write modifying retired tables and columns: drops those values, emits values.dropped, and executes remainder; dropping non-key fields drops mutation if only primary key remains while advancing lmid', () => {
  const cloud = cloudStorage(createWorkbook, createTag);
  const events: SynclineEvent[] = [];
  const space = new Space(cloud, [workbook], { events: (event) => events.push(event), retired: ['tag', 'workbook.runs'] });
  const writes: Mutation[] = [
    {
      client: 'c1',
      id: 1,
      changes: [
        { op: 'put', table: 'workbook', row: { id: 'w1', note: 'stamp', runs: 5 } },
        { op: 'put', table: 'tag', row: { id: 't1' } },
      ],
    },
    { client: 'c1', id: 2, changes: [{ op: 'patch', table: 'workbook', row: { id: 'w1', runs: 6 } }] },
    { client: 'c1', id: 3, changes: [{ op: 'put', table: 'workbook', row: { id: 'w2', note: 'lid' } }] },
  ];
  expect(space.push(writes)?.lmids).toEqual({ c1: 3 });
  expect(cloud.sql.exec('SELECT id, runs FROM workbook').toArray()).toEqual([
    { id: 'w1', runs: null },
    { id: 'w2', runs: null },
  ]);
  expect(cloud.sql.exec('SELECT * FROM tag').toArray()).toEqual([]);
  expect(space.held()).toEqual([]);
  expect(events.filter(({ type }) => type === 'values.dropped')).toEqual([
    { type: 'values.dropped', client: 'c1', id: 1, names: ['workbook.runs', 'tag'] },
    { type: 'values.dropped', client: 'c1', id: 2, names: ['workbook.runs'] },
  ]);
});

// A space created after a table or column was retired never stored it, so the retired name keeps the case it is written in, while a
// device's pending write spells it as that device stored it.
test('a pushed write naming a retired table or column under another case than the retired name drops those values and runs the rest', () => {
  const cloud = cloudStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT)');
  const space = new Space(cloud, [workbook], { retired: ['Tag', 'workbook.Runs'] });
  const changes: Mutation['changes'] = [
    { op: 'put', table: 'workbook', row: { id: 'w1', note: 'stamp', runs: 5 } },
    { op: 'put', table: 'tag', row: { id: 't1' } },
  ];
  expect(space.push([{ client: 'c1', id: 1, changes }])?.lmids).toEqual({ c1: 1 });
  expect(space.held()).toEqual([]);
  expect(cloud.sql.exec('SELECT id, note FROM workbook').toArray()).toEqual([{ id: 'w1', note: 'stamp' }]);
});

test('a pushed patch left holding only its key once retired values are dropped is omitted, so a stored row failing checks does not hold it', () => {
  const parent = sqliteTable('parent', { id: text().primaryKey() });
  const child = sqliteTable('child', { id: text().primaryKey(), parent: text().references(() => parent.id) });
  // The cloud table declares no foreign key, so a row referencing a missing parent can be stored, as one stored before the rule.
  const cloud = cloudStorage(
    'CREATE TABLE parent (id TEXT PRIMARY KEY)',
    'CREATE TABLE child (id TEXT PRIMARY KEY, parent TEXT, note TEXT)',
  );
  const space = new Space(cloud, [parent, child], { retired: ['child.note'] });
  cloud.sql.exec("INSERT INTO child (id, parent) VALUES ('c1', 'gone')");
  const patch = { op: 'patch', table: 'child', row: { id: 'c1', note: 'lid' } } as const;
  expect(space.push([{ client: 'd1', id: 1, changes: [patch] }])?.lmids).toEqual({ d1: 1 });
  expect(space.held()).toEqual([]);
});

test('values a pushed write running alone drops are reported once it commits: not for a write held, nor for each storage error retried', () => {
  // A deletion keeps each write out of runs, so it runs alone
  const dropping = (id: number): Mutation => ({
    client: 'c1',
    id,
    changes: [
      { op: 'put', table: 'workbook', row: { id: `w${id}`, note: 'stamp', runs: 5 } },
      { op: 'del', table: 'workbook', key: { id: 'none' } },
    ],
  });
  const opened = (readOnly: (typeof workbook)[]) => {
    const storage = cloudStorage(createWorkbook);
    const events: SynclineEvent[] = [];
    const space = new Space(storage, [workbook], { events: (event) => events.push(event), retired: ['workbook.runs'], readOnly });
    return { storage, space, events };
  };
  // Held whole, with the values it would have dropped
  const held = opened([workbook]);
  held.space.push([dropping(1)]);
  expect(held.events.map(({ type }) => type)).toEqual(['write.held']);

  const { storage, space, events } = opened([]);
  const exec = storage.sql.exec;
  storage.sql.exec = (sql: string, ...bindings: unknown[]) => {
    if (sql.startsWith('INSERT INTO "workbook"')) throw new Error('SQLITE_IOERR: disk I/O error');
    return exec(sql, ...bindings);
  };
  expect(() => space.push([dropping(1)])).toThrow('disk I/O error');
  expect(events).toEqual([]);
  storage.sql.exec = exec;
  expect(space.push([dropping(1)])?.lmids).toEqual({ c1: 1 });
  expect(events).toEqual([{ type: 'values.dropped', client: 'c1', id: 1, names: ['workbook.runs'] }]);
});
