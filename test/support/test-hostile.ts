import fc from 'fast-check';
import { expect } from 'vitest';

// Hostile values for integrator options and parameters: what a caller without type checking, an unset or mistyped environment variable,
// or a stray computation can hand over. A boundary either takes each value as given or refuses it with an error naming the option.

const lone = ['\uD800', '\uDBFF', '\uDC00', '\uDFFF'];

/** Values every check meets: numbers on the edges of integers, fractions, and IEEE 754; text that is empty, holds a NUL, a lone surrogate, or path parts; values of other types. */
const fixed: unknown[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  0,
  -0,
  -1,
  0.5,
  1,
  2 ** 31 - 1,
  2 ** 31,
  2 ** 53,
  Number.MAX_VALUE,
  Number.MIN_VALUE,
  '',
  '\0',
  'a\0b',
  ' ',
  '.',
  '..',
  '/',
  'a/b',
  '\\',
  '1',
  ...lone,
  1n,
  true,
  false,
  [],
  [1],
  ['a'],
  {},
  { length: 1 },
  new Date(Number.NaN),
  () => 1,
  Symbol('x'),
  undefined,
  null,
];

/** Random values of the same kinds, shrinking toward simple ones. */
const random = fc.oneof(
  fc.double(),
  fc.integer(),
  fc.bigInt(),
  fc.string({ unit: fc.oneof(fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }), fc.constantFrom(...lone)), maxLength: 6 }),
);

/**
 * Runs check on every hostile value, the given edges (the option's limits and the values beside them), and numRuns random values,
 * reporting the simplest value that fails.
 */
export const eachHostile = (edges: unknown[], check: (value: unknown) => Promise<void> | void, numRuns = 30) =>
  fc.assert(
    fc.asyncProperty(random, async (value) => check(value)),
    { endOnFailure: true, numRuns: fixed.length + edges.length + numRuns, examples: [...fixed, ...edges].map((value) => [value]) },
  );

/**
 * Returns undefined once run settles, or the message of what it threw, escaped: a lone surrogate in it would break the connection
 * between workerd and the test runner.
 */
export async function refusal(run: () => unknown) {
  try {
    await run();
    return undefined;
  } catch (error) {
    return JSON.stringify(String(error));
  }
}

/** Expects a legal value taken, and any other refused with an error matching names. */
export function expectTaken(refused: string | undefined, legal: boolean, names: string | RegExp) {
  if (legal) expect(refused).toBeUndefined();
  else expect(refused).toMatch(names);
}

/** A plain record, such as an object literal. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** A record of tables shaped like a module namespace object (`import * as schema`): no prototype. */
export const namespaceOf = (tables: Record<string, unknown>) => Object.assign(Object.create(null) as object, tables);

/** Retired names: tables and columns ("table.column"), each letters, digits, and underscores, not starting with a digit. */
export const isRetired = (value: unknown) =>
  Array.isArray(value) && value.every((name) => typeof name === 'string' && /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/.test(name));
