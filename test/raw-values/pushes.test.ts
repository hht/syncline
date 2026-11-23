import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import type { Space } from '../../src/cloud/space.ts';
import type { Device } from '../support/test-device.ts';
import { closeInstalled, holds, push, synced, syncedPair } from '../support/test-roundtrip.ts';
import { char, type columns, counter, type Item, item, itemNames, kinds, pair, reading, utf8 } from '../support/test-values.ts';

// Pushes as a faulty client may send them: values of another type than their column's are held, as are resubmits giving them; the
// others read back as written on the cloud and devices.

/** Values a faulty client may push for a column: any JSON value, besides those of the column's own wire type. */
const wireLoose = fc.oneof(
  fc.string({ unit: char, maxLength: 8 }),
  fc.constantFrom('5', '1.5', '', '{"a":1}', '[1'),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(0, 1, 2, 1.5, -0, 8.64e12, 8.64e12 + 1, 2 ** 53),
  fc.constant(null),
  fc.boolean(),
  fc.constantFrom([1], { a: 1 }),
);
/** Values of each column as a device pushes them: text as strings, the other columns as numbers. */
const wireOwn: Record<keyof typeof columns, fc.Arbitrary<unknown>> = {
  label: fc.string({ unit: char, maxLength: 8 }),
  count: fc.maxSafeInteger(),
  ratio: fc.double({ noNaN: true, noDefaultInfinity: true }),
  done: fc.constantFrom(0, 1),
  at: fc.integer({ min: -8.64e12, max: 8.64e12 }),
  atMs: fc.integer({ min: -8.64e15, max: 8.64e15 }),
  data: fc.jsonValue({ maxDepth: 2 }).map((value) => JSON.stringify(value)),
  kind: fc.constantFrom(...kinds),
  code: fc.string({ unit: char, maxLength: 4 }).filter((code) => code.length <= 4),
  status: fc.string({ unit: char, maxLength: 8 }),
};
const wireRow = fc.record(
  {
    id: fc.oneof({ weight: 6, arbitrary: fc.string({ unit: char, maxLength: 12 }) }, { weight: 1, arbitrary: wireLoose }),
    ...Object.fromEntries(
      itemNames.map((name) => [name, fc.oneof({ weight: 5, arbitrary: wireOwn[name] }, { weight: 1, arbitrary: wireLoose })]),
    ),
  },
  { requiredKeys: ['id'] },
);

const integerWithin = (range: number) => (value: unknown) => Number.isSafeInteger(value) && Math.abs(value as number) <= range;
/** What each item column accepts on the wire; null is accepted where the column may be null. */
const wireAccepts: Record<keyof Item, (value: unknown) => boolean> = {
  id: (value) => typeof value === 'string' && utf8(JSON.stringify({ id: value })) <= 512,
  label: (value) => typeof value === 'string',
  count: integerWithin(2 ** 53 - 1),
  ratio: (value) => typeof value === 'number',
  done: (value) => value === 0 || value === 1,
  at: integerWithin(8.64e12),
  atMs: integerWithin(8.64e15),
  data: (value) => {
    try {
      JSON.parse(value as string);
      return typeof value === 'string';
    } catch {
      return false;
    }
  },
  kind: (value) => (kinds as readonly unknown[]).includes(value),
  code: (value) => typeof value === 'string' && value.length <= 4,
  status: (value) => typeof value === 'string',
};
const wireAccepted = (row: Record<string, unknown>) =>
  Object.entries(row).every(
    ([field, value]) => (value === null && field !== 'id' && field !== 'status') || wireAccepts[field as keyof Item](value),
  );

/** The row Drizzle reads after the cloud accepted a pushed row, following each column mode's documented mapping. */
const wireRead = (row: Record<string, unknown>): Item => {
  const or = <T>(field: string, map: (value: never) => T) =>
    row[field] === undefined || row[field] === null ? null : map(row[field] as never);
  return {
    id: row.id as string,
    label: or('label', (value: string) => value),
    count: or('count', (value: number) => value + 0),
    ratio: or('ratio', (value: number) => value + 0),
    done: or('done', (value: number) => value === 1),
    at: or('at', (value: number) => new Date(value * 1000)),
    atMs: or('atMs', (value: number) => new Date(value)),
    data: or('data', (value: string) => JSON.parse(value)),
    kind: or('kind', (value: Item['kind']) => value),
    code: or('code', (value: string) => value),
    status: row.status === undefined ? 'new' : (row.status as string),
  };
};

/** Pushes one write of a faulty client; returns whether the cloud held it. */
async function pushed(space: Space, from: Device, online: Device[], id: number, changes: unknown[]) {
  const before = space.held().length;
  await push(space, from, JSON.stringify([{ client: 'faulty', id, ...(id === 1 && { first: true }), changes }]), online);
  return space.held().length > before;
}

test('pushes of values of another type than their column are held; the others read back unchanged on the cloud and devices', async () => {
  await fc.assert(
    fc
      .asyncProperty(wireRow, fc.option(wireLoose, { nil: undefined }), async (row, key) => {
        const { space, phone, online, copies } = await syncedPair();

        const accepted = wireAccepted(row);
        expect(await pushed(space, phone.device, online, 1, [{ op: 'put', table: 'item', row }]), JSON.stringify(space.held())).toBe(
          !accepted,
        );
        holds(copies, item, accepted ? [wireRead(row)] : []);
        if (!accepted) return;

        // A delete giving a key of another type is held too, leaving the row.
        const by = key === undefined ? row.id : key;
        const held = await pushed(space, phone.device, online, 2, [{ op: 'del', table: 'item', key: { id: by } }]);
        expect(held, JSON.stringify(space.held())).toBe(typeof by !== 'string');
        holds(copies, item, !held && by === row.id ? [] : [wireRead(row)]);
      })
      .afterEach(closeInstalled),
    { numRuns: 60 },
  );
});

test('pushes giving key columns values of another type are held', async () => {
  const { cloud, space, devices } = await synced(1);
  const [phone] = devices;
  if (!phone) throw new Error('one device');
  const puts: [SQLiteTable, string, Record<string, unknown>][] = [
    [counter, 'counter', { id: '5' }],
    [reading, 'reading', { at: '1.5' }],
    [pair, 'pair', { name: 5, n: 1 }],
    [pair, 'pair', { name: 'a', n: '1' }],
  ];
  for (const [index, [table, name, row]] of puts.entries()) {
    expect(await pushed(space, phone.device, [phone.device], index + 1, [{ op: 'put', table: name, row }]), JSON.stringify(row)).toBe(true);
    holds([phone.storage, cloud], table, []);
  }
});

test('a resubmit replacing a held write with values of another type than their column throws, and the write stays held', async () => {
  const { cloud, space, devices } = await synced(1);
  const [phone] = devices;
  if (!phone) throw new Error('one device');
  expect(await pushed(space, phone.device, [phone.device], 1, [{ op: 'put', table: 'counter', row: { id: '5' } }])).toBe(true);
  for (const row of [{ id: 5 }, { id: 'x', label: 5 }, { id: 'x', count: '5' }])
    expect(() => space.resubmit('faulty', 1, [{ op: 'put', table: 'item', row }])).toThrow(/must be (text|a number)/);
  expect(space.held()).toHaveLength(1);
  holds([cloud], item, []);
  holds([cloud], counter, []);
});
