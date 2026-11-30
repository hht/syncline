import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { dropRetired, nextDrop } from '../../src/cloud/evolution.ts';
import { Space } from '../../src/cloud/space.ts';
import { queryOf } from '../../src/sqlite/storage.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A retired table is dropped once its grace period ends: a table of Syncline, of the Durable Object, or of SQLite, retired by mistake,
// would break the space for good or fail every upkeep retry.

const item = sqliteTable('item', { id: text().primaryKey() });

test('a space retiring a table no declaration holds throws before recording it', () => {
  const cloud = cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY)');
  expect(() => new Space(cloud, [item], { retired: ['_syncline_commit'] })).toThrow('retired name _syncline_commit: tables starting with');
  expect(cloud.sql.exec("SELECT name FROM sqlite_schema WHERE name = '_syncline_retired'").toArray()).toEqual([]);
});

// A release taking such names may have recorded them; their drops never come due.
test('a table of Syncline, the Durable Object, or SQLite recorded as retired is never dropped', () => {
  const cloud = cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY)', 'CREATE TABLE "_cf_KV" (key TEXT PRIMARY KEY)');
  new Space(cloud, [item]);
  cloud.sql.exec('ANALYZE');
  cloud.sql.exec("INSERT INTO _syncline_retired VALUES ('_syncline_commit', 0), ('_cf_KV', 0), ('sqlite_stat1', 0)");
  dropRetired(queryOf(cloud), ['item'], Date.now() + 365 * 86_400_000);
  const kept = "SELECT name FROM sqlite_schema WHERE name IN ('_syncline_commit', '_cf_KV', 'sqlite_stat1') ORDER BY name";
  expect(cloud.sql.exec(kept).toArray()).toEqual([{ name: '_cf_KV' }, { name: '_syncline_commit' }, { name: 'sqlite_stat1' }]);
});

// A release recording a retired name under one case and a later one under another both name the table: its grace runs from the first.
test('a table retired under two cases is dropped 30 days after the earlier record', () => {
  const cloud = cloudStorage('CREATE TABLE item (id TEXT PRIMARY KEY)', 'CREATE TABLE tag (id TEXT PRIMARY KEY)');
  new Space(cloud, [item]);
  const query = queryOf(cloud);
  query("INSERT INTO _syncline_retired VALUES ('Tag', 1000)");
  new Space(cloud, [item], { retired: ['tag'] });
  expect(query('SELECT name FROM _syncline_retired ORDER BY name').map(({ name }) => name)).toEqual(['Tag', 'tag']);
  expect(nextDrop(query, [])).toEqual({ name: 'tag', at: 1000 + 30 * 24 * 3_600_000 });
});
