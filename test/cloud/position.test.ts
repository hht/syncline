import fc from 'fast-check';
import { expect, test } from 'vitest';
import { canonicalPosition, decodePosition, encodePosition, type Position, rangesOf, recognize } from '../../src/cloud/position.ts';

// Reader positions as cursor text: every position survives encoding exactly, in one canonical text whatever order its key columns come
// in; a cursor holding a malformed range is refused; recognition keeps the ranges whose bounds hold their table's key.

const name = fc.stringMatching(/^[a-z]{1,3}$/);
const value = fc.oneof(
  fc.constant(null),
  fc.string({ unit: 'binary' }).filter((text) => text.isWellFormed()),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((number) => !Object.is(number, -0)),
);
const key = fc.dictionary(name, value, { minKeys: 1, maxKeys: 3 });
const cookie = fc.record({ version: fc.nat(), nonce: fc.nat() });
const range = fc.record({ table: name, after: key, until: key }, { requiredKeys: ['table'] });
const position: fc.Arbitrary<Position> = fc.record(
  {
    full: fc.boolean(),
    round: fc.record({ from: fc.option(cookie, { nil: null }), to: cookie }),
    scan: fc.record({ table: name, bucket: fc.string(), after: key }, { requiredKeys: ['table'] }),
    ranges: fc.array(range, { minLength: 1, maxLength: 4 }),
    sub: fc.string(),
    added: fc.constant(true as const),
    tail: fc.record({ at: cookie, index: fc.nat() }, { requiredKeys: ['at'] }),
    seen: cookie,
    carried: fc.oneof(fc.constant(null), fc.integer(), fc.string()),
  },
  { requiredKeys: ['full', 'round', 'tail'] },
);

/** The position with the columns of every key it holds in reverse order. */
const reversed = (position: Position): Position => {
  const flip = (key: Record<string, unknown>) => Object.fromEntries(Object.entries(key).toReversed());
  return {
    ...position,
    ...(position.scan && { scan: { ...position.scan, ...(position.scan.after && { after: flip(position.scan.after) }) } }),
    ...(position.ranges && {
      ranges: position.ranges.map((range) => ({
        ...range,
        ...(range.after && { after: flip(range.after) }),
        ...(range.until && { until: flip(range.until) }),
      })),
    }),
  };
};

test('a position decodes from its cursor text as it was, and encodes to one text whatever order its key columns come in', () => {
  fc.assert(
    fc.property(position, (position) => {
      const text = encodePosition(position);
      expect(decodePosition(text)).toEqual(position);
      expect(encodePosition(reversed(position))).toBe(text);
    }),
  );
});

// A device compares the cursor the shared cloud echoes, canonical, byte for byte with the one it staged, which the cloud sent: an
// encoding whose canonical form differed would make devices refuse every response until resync.
test('a cursor the cloud sends is already canonical: canonicalizing it changes no byte', () => {
  fc.assert(
    fc.property(position, (position) => {
      const text = encodePosition(position);
      expect(canonicalPosition(text)).toBe(text);
    }),
  );
});

test('a cursor holding any malformed range is refused, whatever ranges stand beside it', () => {
  const malformed = fc.oneof(fc.constant(7), fc.constant('a'), fc.constant([1]), fc.constant({ a: [1] }), fc.constant({ a: true }));
  fc.assert(
    fc.property(
      position,
      fc.array(range, { minLength: 1, maxLength: 4 }),
      fc.nat(),
      fc.constantFrom('after', 'until'),
      malformed,
      (position, ranges, at, bound, bad) => {
        const cursor = JSON.parse(encodePosition({ ...position, ranges })) as { ranges: Record<string, unknown>[] };
        const index = at % ranges.length;
        cursor.ranges[index] = { ...cursor.ranges[index], [bound]: bad };
        expect(decodePosition(JSON.stringify(cursor))).toBeUndefined();
      },
    ),
  );
});

test('recognition keeps ranges whose bounds hold their table key, widens ranges of tables no longer synced, and refuses the rest', () => {
  const keyOf = (table: string) => (table === 'gone' ? undefined : ['id']);
  const context = { onHistory: () => true, key: keyOf };
  const at = { version: 1, nonce: 2 };
  const cursor = (ranges: NonNullable<Position['ranges']>) =>
    encodePosition({ full: false, round: { from: at, to: at }, ranges, tail: { at } });
  const bounded = [{ table: 'note', after: { id: 'a' }, until: { id: 'b' } }];
  expect(recognize(cursor(bounded), context)?.ranges).toEqual(bounded);
  expect(recognize(cursor([{ table: 'gone', after: { x: 1 } }]), context)?.ranges).toEqual([{ table: 'gone' }]);
  expect(recognize(cursor([{ table: 'note', after: { x: 1 } }]), context)).toBeUndefined();
  expect(recognize(cursor([{ table: 'note', until: { x: 1 } }]), context)).toBeUndefined();
});

test('requested ranges come out one per table, sorted by table, the last request for a table winning', () => {
  fc.assert(
    fc.property(fc.array(fc.record({ table: name, after: fc.record({ id: value }) }, { requiredKeys: ['table'] })), (requested) => {
      const ranges = rangesOf(requested, () => ['id']);
      const tables = [...new Set(requested.map(({ table }) => table))].sort();
      expect(ranges).toEqual(tables.map((table) => requested.findLast((range) => range.table === table)));
    }),
  );
});
