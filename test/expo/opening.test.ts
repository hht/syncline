import { integer, type SQLiteTable, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { opening, sharing } from '../../src/expo/opening.ts';
import type { OpenOptions, Schema } from '../../src/expo/syncline.ts';
import type { StandardSchema } from '../../src/tables/validation.ts';

// What openSyncline and openShared send the core: each option of the wrong type is refused with an error naming it, the rule it breaks,
// and the value given; read-only tables, validated tables, atomic groups, and checksum settings reach the core as given.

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

const reading = sqliteTable('reading', { id: text().primaryKey(), value: integer(), unit: text(), at: integer(), zone: text() });
const rate = sqliteTable('rate', { id: text().primaryKey(), value: integer(), currency: text() });
const scratch = sqliteTable('scratch', { id: text().primaryKey(), a: text(), b: text() });
const grouped = (atomic: unknown) =>
  open({ schema: { note, reading, rate }, readOnly: [rate], localOnly: { scratch }, atomic }).config.atomic;

test('openSyncline sends the core atomic groups by table and column name, none when the option is left out', () => {
  expect(
    grouped([
      [reading.value, reading.unit],
      [reading.zone, reading.at],
    ]),
  ).toEqual([
    { table: 'reading', columns: ['value', 'unit'] },
    { table: 'reading', columns: ['zone', 'at'] },
  ]);
  expect(grouped([])).toEqual([]);
  expect(open({}).config.atomic).toEqual([]);
});

test('openSyncline refuses an atomic option that is not arrays of Drizzle columns, or a group breaking a rule, naming the rule', () => {
  for (const atomic of [
    null,
    'weight',
    {},
    [reading.value],
    [['weight', 'unit']],
    [[reading.value, { name: 'unit' }]],
    [[reading]],
    [[Number.NaN, reading.unit]],
    // biome-ignore lint/suspicious/noSparseArray: a hole is a value integrators can pass
    [[reading.value, , reading.unit]],
    // biome-ignore lint/suspicious/noSparseArray: a hole is a value integrators can pass
    [, [reading.value, reading.unit]],
  ])
    expect(() => grouped(atomic)).toThrow(new TypeError('atomic must be an array of arrays of Drizzle SQLite columns'));
  for (const [atomic, message] of [
    [[[]], 'An atomic group must hold at least two columns'],
    [[[reading.value]], 'An atomic group must hold at least two columns'],
    [[[reading.value, rate.value]], 'Atomic group holds columns of several tables: reading.value, rate.value'],
    [[[scratch.a, scratch.b]], "Atomic group's table is not in synced tables: scratch; include it in schema tables"],
    [[[rate.value, rate.currency]], "Atomic group's table is read-only, so local writes never change it: rate"],
    [[[reading.id, reading.value]], 'Atomic group holds a primary key column, which never changes: reading.id'],
    [
      [[reading.value, reading.value]],
      'Column reading.value is in two atomic groups, or twice in one; merge groups sharing a column into one',
    ],
    [
      [
        [reading.value, reading.unit],
        [reading.at, reading.unit],
      ],
      'Column reading.unit is in two atomic groups, or twice in one; merge groups sharing a column into one',
    ],
  ] as const)
    expect(() => grouped(atomic)).toThrow(new Error(message));
});
