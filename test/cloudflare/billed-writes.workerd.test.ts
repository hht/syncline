import { runInDurableObject } from 'cloudflare:test';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Rows } from '../../src/tables/rows.ts';
import { object, online, put, space, stamp } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// Billed row writes of pushed writes, as the Durable Object counts them (rowsWritten, indexes included).

test('a pushed patch giving an indexed column its stored value bills no write for the row or the index', async () => {
  const { name, phone: device } = await online(1);
  device.push(stamp);
  await device.next();
  device.push({ id: 2, changes: [put('tag', { id: 't1', note_id: 'n1' })] });
  await device.next();
  device.push({ id: 3, changes: [{ op: 'patch', table: 'tag', row: { id: 't1', note_id: 'n1' } }] });
  await device.next();
  const [inserted, patched] = await runInDurableObject(object(name), (_: TestSpace, state) =>
    state.storage.sql.exec('SELECT used, keys FROM _syncline_commit WHERE version >= 2 ORDER BY version').toArray(),
  );
  // Billed writes, counted for the day: the patch bills the client row and commit log row only, where setting note_id would bill the
  // tag row and its note_id index entry too, as the insert did.
  expect(inserted).toEqual({ used: 7, keys: JSON.stringify([['tag', { id: 't1' }]]) });
  expect(patched).toEqual({ used: 9, keys: '[]' });
});

test('a pushed patch of several columns bills the row and the index entries of the columns that change, nothing when none does', async () => {
  const item = sqliteTable('billed', { id: text().primaryKey(), amount: integer(), unit: text(), parent: text() });
  const billed = await runInDurableObject(object(space()), (_: TestSpace, state) => {
    const sql = state.storage.sql;
    sql.exec('CREATE TABLE billed (id TEXT PRIMARY KEY, amount INTEGER, unit TEXT, parent TEXT) WITHOUT ROWID');
    sql.exec('CREATE INDEX billed_unit ON billed (unit)');
    sql.exec('CREATE INDEX billed_parent ON billed (parent)');
    sql.exec("INSERT INTO billed VALUES ('i1', 10, 'KG', 'p')");
    let written = 0;
    const query = (statement: string, ...bindings: unknown[]) => {
      const cursor = sql.exec(statement, ...bindings);
      const rows = cursor.toArray();
      written += cursor.rowsWritten;
      return rows;
    };
    const changed = Object.assign(() => undefined, { room: { rows: 10, bytes: 1_000_000 }, maxRows: 10 });
    return [
      { id: 'i1', amount: 30, unit: 'KG', parent: 'p' },
      { id: 'i1', amount: 30, unit: 'LBS', parent: 'p' },
      { id: 'i1', amount: 30, unit: 'LBS', parent: 'p' },
    ].map((row) => {
      written = 0;
      new Rows([item]).write(query, [{ op: 'patch', table: 'billed', row }], changed);
      return written;
    });
  });
  // Setting every column given would bill the row and both index entries each time.
  expect(billed).toEqual([1, 2, 0]);
});
