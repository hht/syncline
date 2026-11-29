import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Device } from '../support/test-device.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Reads the UI issues run in order with what the app asked before them, though an open local write holds them back.

const note = sqliteTable('note', { id: text().primaryKey() });

test('which tables a query reads is answered in order with queries, so a shared space opened behind an open local write has its tables by then', async () => {
  const device = new Device(deviceStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), [note]);
  const { promise: gate, resolve } = Promise.withResolvers<void>();
  const writing = device.write(() => gate);
  const project = sqliteTable('project', { id: text().primaryKey() });
  device.shared('cabinet', [project]);
  const tables = device.tablesOf('SELECT id FROM project');
  resolve();
  await writing;
  expect(await tables).toEqual(['project']);
});
