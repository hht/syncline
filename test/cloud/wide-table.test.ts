import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Server writes stay within the limits Durable Object SQL sets on one statement, on the widest table it allows.
// @see https://developers.cloudflare.com/durable-objects/platform/limits/

const names = Array.from({ length: 99 }, (_, index) => `c${index}`);
const wide = sqliteTable('wide', { id: integer().primaryKey(), ...Object.fromEntries(names.map((name) => [name, text()])) });
const createWide = `CREATE TABLE wide (id INTEGER PRIMARY KEY, ${names.map((name) => `${name} TEXT`).join(', ')})`;
const row = (value: string) => ({ id: 1, ...Object.fromEntries(names.map((name) => [name, `${value} ${name}`])) });

test('a server upsert writes every column of a table of 100 columns, inserting and then updating, within 100 bound parameters', () => {
  const space = new Space(cloudStorage(createWide), [wide]);
  space.mutate((tx) => tx.upsert(wide, row('first')));
  const { patch } = space.mutate((tx) => tx.upsert(wide, row('second')));
  expect(patch).toEqual([{ op: 'put', table: 'wide', key: { id: 1 }, row: row('second') }]);
});
