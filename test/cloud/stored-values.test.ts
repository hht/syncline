import { sql } from 'drizzle-orm';
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { type StandardSchema, type Validation, ValidationError } from '../../src/tables/validation.ts';
import { Device } from '../support/test-device.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// The cloud judges each row a write stores against its column definitions, and gives integrator Standard Schemas the row as Drizzle
// reads it: a write storing a row that breaks either is refused naming each column and why.

const item = sqliteTable('item', {
  id: text().primaryKey(),
  title: text().notNull(),
  kind: text({ enum: ['plain', 'fancy'] }),
  code: text({ length: 4 }),
  body: text({ mode: 'json' }),
  runs: integer(),
  done: integer({ mode: 'boolean' }),
  at: integer({ mode: 'timestamp_ms' }),
  weight: real(),
});
// The table declares no type checks of its own, as a cloud table holding a column of another type than these is not STRICT.
const create =
  'CREATE TABLE item (id TEXT PRIMARY KEY, title TEXT, kind TEXT, code TEXT, body TEXT, runs INTEGER, done INTEGER, at INTEGER, weight REAL)';
const spaceOf = (validation?: Validation) => new Space(cloudStorage(create), [item], validation ? { validation } : {});

test('a pushed row breaking column definitions is held, naming each column and why', () => {
  const space = spaceOf();
  const row = { id: 'i1', title: null, kind: 'odd', code: 'LONGER', body: '{bad', runs: 2 ** 53, done: 2 };
  const poke = space.push([{ client: 'c1', id: 1, changes: [{ op: 'put', table: 'item', row }] }]);
  expect(poke?.held).toEqual([
    expect.objectContaining({
      reason:
        'Table item row violates schema: title: must not be null; kind: must be one of: plain, fancy; code: exceeds 4 UTF-16 code units; ' +
        'body: must be valid JSON; runs: must be an integer; done: must be 0 or 1',
    }),
  ]);
});

test('a text length counts UTF-16 code units: two emoji fill 4, and a letter more is refused though 3 characters', () => {
  const space = spaceOf();
  const pushed = (id: number, code: string) =>
    space.push([{ client: 'c1', id, changes: [{ op: 'put', table: 'item', row: { id: code, title: 't', code } }] }])?.held ?? [];
  expect([pushed(1, '😀😀'), pushed(2, '😀😀a')]).toEqual([
    [],
    [expect.objectContaining({ reason: expect.stringContaining('code: exceeds 4') })],
  ]);
});

test('JSON columns are judged as SQLite json_valid judges them: nesting at most 1000 levels, brackets inside strings not counted', () => {
  const space = spaceOf();
  const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
  const bodies = [
    nested(1000),
    nested(1001),
    `[${JSON.stringify('['.repeat(1001))}]`,
    `[${JSON.stringify('\\"['.repeat(1001))}]`,
    `[${'[],'.repeat(1001)}[]]`,
    `[${'{},'.repeat(1001)}{}]`,
  ];
  const poke = space.push(
    bodies.map((body, index) => ({
      client: 'c1',
      id: index + 1,
      changes: [{ op: 'put', table: 'item', row: { id: `i${index}`, title: 't', body } }],
    })),
  );
  expect(poke?.held).toEqual([{ client: 'c1', id: 2, reason: 'Table item row violates schema: body: must be valid JSON' }]);
});

test('a server write binding SQL expressions that store values their columns do not hold is refused', () => {
  const space = spaceOf();
  // A custom type may bind an SQL expression, which the server write leaves to the stored row's validation.
  const bound = (expression: string) => sql.raw(expression) as unknown as never;
  expect(() =>
    space.mutate((tx) => tx.insert(item, { id: 'i1', title: bound("x'00'"), runs: bound("'five'"), weight: bound('9e999') })),
  ).toThrow('Table item row violates schema: title: must be text; runs: must be an integer; weight: must be a finite number');
});

test('Standard Schema validates the row as Drizzle reads it, null columns as null', () => {
  const seen: unknown[] = [];
  const recording: StandardSchema = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => {
        seen.push(value);
        return { value };
      },
    },
  };
  const space = spaceOf(new Map([[item, recording]]));
  const full = {
    id: 'i1',
    title: 't',
    kind: 'fancy',
    code: 'AB12',
    body: { a: [1] },
    runs: 3,
    done: true,
    at: new Date('2026-10-18T03:45:12.345Z'),
    weight: 2.5,
  } satisfies typeof item.$inferInsert;
  space.mutate((tx) => tx.insert(item, full));
  space.mutate((tx) => tx.insert(item, { id: 'i2', title: 't' }));
  const empty = { kind: null, code: null, body: null, runs: null, done: null, at: null, weight: null };
  expect(seen).toEqual([full, { id: 'i2', title: 't', ...empty }]);
});

test('Standard Schema issues and errors reach the server write: issue paths joined by dots, no path as the row, a throw as the cause', () => {
  type Issues = { issues: { message: string; path?: (PropertyKey | { key: PropertyKey })[] }[] };
  const refusal = (validate: () => Issues) => {
    const space = spaceOf(new Map([[item, { '~standard': { version: 1 as const, vendor: 'test', validate } }]]));
    try {
      space.mutate((tx) => tx.insert(item, { id: 'i1', title: 't' }));
    } catch (error) {
      return error;
    }
    throw new Error('the server write passed');
  };
  const issues = refusal(() => ({ issues: [{ message: 'invalid', path: ['body', { key: 0 }] }, { message: 'whole' }] }));
  expect(issues).toBeInstanceOf(ValidationError);
  expect((issues as ValidationError).issues).toEqual([
    { path: ['body', 0], message: 'invalid' },
    { path: [], message: 'whole' },
  ]);
  expect((issues as ValidationError).message).toBe('Table item row violates schema: body.0: invalid; : whole');
  const thrown = new TypeError('Integrator schema failed');
  const error = refusal(() => {
    throw thrown;
  });
  expect(error).toMatchObject({ message: 'Integrator schema failed', cause: thrown });
});

test('validation that is not a Map from tables to Standard Schema definitions is refused on devices and the cloud', () => {
  for (const schema of [null, {}, { '~standard': null }, { '~standard': {} }, { '~standard': { validate: 'yes' } }]) {
    const validation = new Map([[item, schema as unknown as StandardSchema]]);
    const message = 'validation must be a Map from tables to Standard Schema definitions';
    expect(() => new Device(deviceStorage(create), [item], { validation })).toThrow(message);
    expect(() => spaceOf(validation)).toThrow(message);
  }
});
