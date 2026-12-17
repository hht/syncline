import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk, Poke } from '../../src/protocol/messages.ts';
import type { PullRequest } from '../../src/protocol/pull-url.ts';
import { Space as CheckedSpace } from '../support/test-checksum.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Writes and reads stay within the limits Durable Object SQL sets on one statement, on the widest table it allows: 100 columns, an
// expression depth of 100, and 100 bound parameters.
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

/** Pulls from `request` to the final chunk, returning it with the rows of every chunk. */
function pullToEnd(pull: (request: PullRequest) => Poke | Chunk, request: PullRequest) {
  const patch: unknown[] = [];
  for (let next = request; ; ) {
    const chunk = pull(next);
    patch.push(...chunk.patch);
    if ('cookie' in chunk) return { last: chunk, patch };
    next = { ...request, cursor: chunk.next };
  }
}

test('a full download and a checksum of a table of 100 columns read each row within an expression depth of 100', () => {
  const space = new CheckedSpace(cloudStorage(createWide), [wide]);
  space.mutate((tx) => tx.insert(wide, row('first')));
  const { last, patch } = pullToEnd((request) => space.pull(request, 1_000_000), { cookie: null, checksum: '' });
  expect(patch).toContainEqual({ op: 'put', table: 'wide', key: { id: 1 }, row: row('first') });
  expect(last.checksum?.rows).toBe(1);
});
