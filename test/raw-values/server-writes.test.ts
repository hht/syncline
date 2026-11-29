import fc from 'fast-check';
import { expect, test } from 'vitest';
import { closeInstalled, failure, holds, mutate, synced } from '../support/test-roundtrip.ts';
import { char, columns, type Item, type ItemWrite, item, itemNames, problems, readBack } from '../support/test-values.ts';

// Server writes given values of another type than their column's are refused; the others read back as written on the cloud and devices.

/** JavaScript values of every type, which a server write must refuse in a column of another type. */
const loose = fc.oneof(
  fc.string({ unit: char, maxLength: 8 }),
  fc.constantFrom('5', '1.5', 'true', 'false', '', 'standard', '{"a":1}'),
  fc.integer(),
  fc.double({ noNaN: true }),
  fc.constantFrom(0, 1, 2, -0, 1.5),
  fc.boolean(),
  fc.date({ noInvalidDate: true }),
  fc.constantFrom({}, [1, 2], 1n, () => 1, Uint8Array.of(97)),
);

const isString = (value: unknown) => typeof value === 'string';
const isNumber = (value: unknown) => typeof value === 'number';
const isJson = (value: unknown) => {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
};
/** The type each item column takes, as Drizzle declares it: a json column takes any value JSON can encode. */
const typeOf: Record<keyof Item, (value: unknown) => boolean> = {
  id: isString,
  label: isString,
  count: isNumber,
  ratio: isNumber,
  done: (value) => typeof value === 'boolean',
  at: (value) => value instanceof Date,
  atMs: (value) => value instanceof Date,
  data: isJson,
  kind: isString,
  code: isString,
  status: isString,
};
const typed = (row: Record<string, unknown>) =>
  Object.entries(row).every(([field, value]) => value === undefined || value === null || typeOf[field as keyof Item](value));

const looseRow = fc.record(
  {
    id: fc.oneof({ weight: 6, arbitrary: fc.string({ unit: char, maxLength: 12 }) }, { weight: 1, arbitrary: loose }),
    ...Object.fromEntries(
      itemNames.map((name) => [name, fc.oneof({ weight: 4, arbitrary: columns[name] }, { weight: 1, arbitrary: loose })]),
    ),
  },
  { requiredKeys: ['id'] },
) as fc.Arbitrary<ItemWrite>;

/** Asserts that a server write threw ValidationError exactly when the row holds a value of another type or breaks a documented limit. */
function judged(error: string | undefined, row: ItemWrite) {
  const reasons = typeof row.id === 'string' && typed(row) ? problems(row) : ['a value of another type'];
  expect(error === undefined, `error: ${error}; expected reasons: ${reasons.join(', ')}`).toBe(reasons.length === 0);
  if (error !== undefined) expect(error).toMatch('Table item row violates schema');
}

test('server writes given values of another type than their column are refused; the others read back unchanged everywhere', async () => {
  const how = fc.constantFrom('insert' as const, 'upsert' as const);
  await fc.assert(
    fc
      .asyncProperty(looseRow, how, fc.option(loose, { nil: undefined }), async (row, how, key) => {
        const { cloud, space, devices } = await synced(1);
        const [phone] = devices;
        if (!phone) throw new Error('one device');
        const copies = [phone.storage, cloud];

        const error = await failure(() => mutate(space, (tx) => tx[how](item, row as typeof item.$inferInsert), [phone.device]));
        judged(error, row);
        holds(copies, item, error === undefined ? [readBack(row)] : []);
        if (error !== undefined) return;

        // A delete given a key of another type is refused too, leaving the row.
        const by = key === undefined ? row.id : key;
        const deleted = await failure(() => mutate(space, (tx) => tx.delete(item, { id: by as string }), [phone.device]));
        expect(deleted === undefined, `error: ${deleted}`).toBe(typeof by === 'string');
        if (deleted !== undefined) expect(deleted).toMatch('Table item row violates schema: id: must be text');
        holds(copies, item, deleted === undefined && by === row.id ? [] : [readBack(row)]);
      })
      .afterEach(closeInstalled),
    { numRuns: 60 },
  );
});
