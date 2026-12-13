import { env } from 'cloudflare:workers';
import { foreignKey, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { deletion, left, rows, schema, tables } from '../support/test-cascades.ts';
import { expectBounded, fillRows, measured, scale } from '../worker/test-reads.ts';

// Cascades on Durable Object SQL: matching referencing rows byte for byte, and through the index the cloud builds on referencing columns.

const inSpace = <T>(body: Parameters<typeof measured<T>>[1]) => measured(env.SPACE.getByName(crypto.randomUUID()), body);

test('a cascade deletes only the rows referencing the deleted key byte for byte, whatever the referencing columns collation', () =>
  inSpace(({ raw, storage }) => {
    for (const sql of schema) raw.sql.exec(sql);
    const space = new Space(storage, tables);
    for (const sql of rows) raw.sql.exec(sql);
    space.push(deletion);
    expect(left((sql) => raw.sql.exec(sql).toArray())).toEqual({ single: ['s2'], double: ['d2'] });
  }));

test('deleting a parent of a two-column key: rowsRead has upper bound when the child table has N unreferencing rows', () =>
  inSpace(({ raw, storage, reads }) => {
    const shelf = sqliteTable('shelf', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
    const book = sqliteTable('book', { id: text().primaryKey(), a: text(), b: text() }, (table) => [
      foreignKey({ columns: [table.a, table.b], foreignColumns: [shelf.a, shelf.b] }),
    ]);
    defineTables(storage, [shelf, book]);
    const space = new Space(storage, [shelf, book]);
    fillRows(raw, 'shelf', 2, `'s' || i, 's'`);
    fillRows(raw, 'book', scale, `'b' || i, 's2', 's'`);
    reads.reset();
    space.push([{ client: 'c', id: 1, changes: [{ op: 'del', table: 'shelf', key: { a: 's1', b: 's' } }] }]);
    expect(raw.sql.exec("SELECT 1 FROM shelf WHERE a = 's1'").toArray()).toHaveLength(0);
    expectBounded(reads.total, `child table has ${scale} rows`);
  }));
