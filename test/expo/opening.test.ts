import { type SQLiteTable, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { opening, sharing } from '../../src/expo/opening.ts';
import type { OpenOptions, Schema } from '../../src/expo/syncline.ts';
import type { StandardSchema } from '../../src/tables/validation.ts';

// What openSyncline and openShared send the core: each option of the wrong type is refused with an error naming it, the rule it breaks,
// and the value given; read-only tables, validated tables, and checksum settings reach the core as given.

const note = sqliteTable('note', { id: text().primaryKey() });
const label = sqliteTable('label', { id: text().primaryKey() });
const draft = sqliteTable('draft', { id: text().primaryKey() });
const valid = { name: 'app', userID: 'u1', url: 'https://sync.test/space', token: async () => 't', schema: { note, label } };
const open = (options: Record<string, unknown>) => opening({ ...valid, ...options } as OpenOptions<Schema>);
const anything: StandardSchema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };

test('openSyncline refuses each option of the wrong type, naming the option, its rule, and the value given', () => {
  for (const [options, message] of [
    [{ name: '' }, 'name must be non-empty well-formed text without /, \\, or NUL, got ""'],
    [{ name: 'a/b' }, 'name must be non-empty well-formed text without /, \\, or NUL, got "a/b"'],
    [{ userID: 5 }, 'userID must be a non-empty well-formed string, got 5'],
    [{ url: '' }, 'url must be a non-empty well-formed string, got ""'],
    [{ token: 'secret' }, 'token must be a function, got "secret"'],
    [{ allowCleartext: 1 }, 'allowCleartext must be a boolean, got 1'],
    [{ discardPending: 'yes' }, 'discardPending must be a boolean, got "yes"'],
    [{ uploadDelay: 0 }, `uploadDelay must be a positive integer of milliseconds at most ${2 ** 31 - 1}, got 0`],
    [{ uploadDelay: Number.NaN }, `uploadDelay must be a positive integer of milliseconds at most ${2 ** 31 - 1}, got NaN`],
    [{ checksumRowsPerDay: 1.5 }, 'checksumRowsPerDay must be a positive integer, got 1.5'],
    [{ schema: [note] }, 'schema must be a record of Drizzle SQLite tables'],
    [{ localOnly: [draft] }, 'localOnly must be a record of Drizzle SQLite tables'],
    [{ readOnly: { label } }, 'readOnly must be an array of Drizzle SQLite tables'],
    [
      { retired: ['note._extra'] },
      'retired name note._extra: tables starting with _syncline_, _cf_, or sqlite_ and the _extra column cannot be retired',
    ],
  ] as const)
    expect(() => open(options)).toThrow(new TypeError(message));
});

test('openSyncline takes counts at both ends of their range: an upload delay of 1 and of 2^31 - 1 milliseconds, and 1 checksum row a day', () => {
  for (const uploadDelay of [1, 2 ** 31 - 1]) expect(() => open({ uploadDelay })).not.toThrow();
  expect(open({ checksumRowsPerDay: 1 }).checksum).toEqual({ rowsPerDay: 1 });
});

test('openShared refuses each argument of the wrong type, naming it, its rule, and the value given', () => {
  const shared = { schema: { note }, url: 'https://sync.test/shared' };
  for (const [name, options, message] of [
    ['', shared, 'Shared space name must be non-empty well-formed text, got ""'],
    ['s', { ...shared, url: 5 }, 'url must be a non-empty well-formed string, got 5'],
    ['s', { ...shared, token: 't' }, 'token must be a function, got "t"'],
    ['s', { ...shared, userID: '' }, 'userID must be a non-empty well-formed string, got ""'],
    ['s', { ...shared, schema: [note] }, 'schema must be a record of Drizzle SQLite tables'],
  ] as const)
    expect(() => sharing(name, options)).toThrow(new TypeError(message));
  expect(sharing('s', shared)).toEqual([note]);
});

test('openSyncline sends the core its read-only tables, the tables validation names, and checksum settings only when given', () => {
  const opened = open({
    readOnly: [label],
    localOnly: { draft },
    validation: new Map<SQLiteTable, StandardSchema>([
      [label, anything],
      [draft, anything],
    ]),
  });
  expect(opened.config).toMatchObject({ readOnly: ['label'], schemas: ['label', 'draft'] });
  expect(opened.checksum).toEqual({});
  expect(open({ checksumRowsPerDay: 500 }).checksum).toEqual({ rowsPerDay: 500 });
  expect(open({}).config).toMatchObject({ readOnly: [], retired: [], schemas: [] });
  expect(open({ retired: ['gone', 'note.old'] }).config).toMatchObject({ retired: ['gone', 'note.old'] });
});
