import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { tryIndex } from '../../src/sqlite/sql.ts';
import { Device } from '../support/test-device.ts';
import { pulled } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// SQL identifier quoting escapes double quotes, and string literals escape single quotes.
// Table and column names are restricted to alphanumeric and underscore, while index names may contain quotes.

const note = sqliteTable('note', { id: text().primaryKey(), quoted: text() }, (table) => [index('by"it\'s').on(table.quoted)]);
const plain = sqliteTable('note', { id: text().primaryKey() });

test('escapes double and single quotes in index names during batch pull landing and drops indexes when retiring columns', async () => {
  const cloud = cloudStorage(`CREATE TABLE note (id TEXT PRIMARY KEY, quoted TEXT)`);
  const space = new Space(cloud, [note]);
  // Batched landing applies when changes exceed 500.
  space.mutate((tx) => {
    for (let index = 0; index < 600; index += 1) tx.insert(note, { id: `n${index}`, quoted: `item ${index}` });
  });
  const storage = deviceStorage(`CREATE TABLE note (id TEXT PRIMARY KEY, quoted TEXT)`, `CREATE INDEX "by""it's" ON note (quoted)`);
  const device = new Device(storage, [note]);
  await device.private.receive(pulled(space, device));
  expect(storage.sql.exec(`SELECT count(*) AS n FROM note WHERE quoted LIKE 'item%'`).toArray()[0]?.n).toBe(600);
  new Device(storage, [plain], { retired: ['note.quoted'] });
  expect(storage.sql.exec('SELECT * FROM note LIMIT 1').toArray()[0]).not.toHaveProperty('quoted');
});

// SQLite runs an index's filter per row, refusing there what a compiled query takes.
test('tryIndex throws what SQLite throws running a filter in an index on a row of nulls, and leaves storage and the enclosing transaction as they were', () => {
  const storage = cloudStorage('CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  storage.sql.exec("INSERT INTO project VALUES ('p1', 'a')");
  const run = (where: string) => () => tryIndex(storage, 'project', ['id'], where);
  // Durable Object SQL limits LIKE and GLOB patterns to 50 bytes.
  const pattern = (bytes: number) => `'${'a'.repeat(bytes)}'`;
  for (const [where, error] of [
    ["date('now') > '2000'", 'non-deterministic use of date() in an index'],
    ['unixepoch() > 0', 'non-deterministic use of unixepoch() in an index'],
    ['status > CURRENT_TIMESTAMP', 'non-deterministic functions prohibited in partial index WHERE clauses'],
    ['random() > 0', 'non-deterministic functions prohibited in partial index WHERE clauses'],
    [`status LIKE ${pattern(51)}`, 'LIKE or GLOB pattern too complex'],
    [`status GLOB ${pattern(51)}`, 'LIKE or GLOB pattern too complex'],
    ['nope = 1', 'no such column: nope'],
  ] as const)
    expect(run(where), where).toThrow(error);
  const schema = () => storage.sql.exec('SELECT type, name, sql FROM sqlite_schema ORDER BY name').toArray();
  const before = schema();
  storage.transactionSync(() => {
    storage.sql.exec("INSERT INTO project VALUES ('p2', 'b')");
    for (const where of [`status LIKE ${pattern(50)}`, "date(status) > '2000'", "status = 'a'"]) expect(run(where), where).not.toThrow();
    expect(run("date('now') > '2000'")).toThrow();
  });
  // Unchecked: a part of the filter the row of nulls skips.
  expect(run("status = 'a' AND date('now') > '2000'")).not.toThrow();
  expect(schema()).toEqual(before);
  expect(storage.sql.exec('SELECT id FROM project ORDER BY id').toArray()).toEqual([{ id: 'p1' }, { id: 'p2' }]);
});
