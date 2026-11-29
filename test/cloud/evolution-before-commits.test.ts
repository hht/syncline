import { expect, test } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { Device, Space } from '../support/test-checksum.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';
import { catchUp, createTag, createWorkbook, rows, tag, workbookWithRuns } from './test-evolution.ts';

// Tables entering sync before a space's first commit: a device may already hold version 0, so rows a table brings in must reach it.

test('a table holding rows that enters sync in a space with no commits yet is rescanned, so devices synced at version 0 receive its rows', async () => {
  const cloud = cloudStorage(createTag);
  const before = new Space(cloud, []);
  cloud.sql.exec('INSERT INTO tag VALUES (?, ?)', 't1', 'lid');
  const storage = deviceStorage(createTag);
  const phone = new Device(storage, [tag]);
  await catchUp(before, phone);
  expect(before.head().version).toBe(0);
  const events: SynclineEvent[] = [];
  const space = new Space(cloud, [tag], { events: (event) => events.push(event) });
  expect(events).toEqual([{ type: 'schema.changed', entered: ['tag'], left: [] }]);
  await catchUp(space, phone);
  expect(rows(storage, 'tag')).toMatchObject([{ id: 't1', name: 'lid' }]);
  // A space opened for the first time with empty tables records them without a commit.
  expect(new Space(cloudStorage(createTag), [tag]).head().version).toBe(0);
});

test('a space that has commits reports an empty table entering sync, even when no table synced before it', () => {
  const cloud = cloudStorage(createTag, createWorkbook);
  new Space(cloud, [workbookWithRuns]).mutate((tx) => tx.insert(workbookWithRuns, { id: 'w1' }));
  new Space(cloud, [], { retired: ['workbook'] });
  const events: SynclineEvent[] = [];
  new Space(cloud, [tag], { events: (event) => events.push(event) });
  expect(events).toEqual([{ type: 'schema.changed', entered: ['tag'], left: [] }]);
});
