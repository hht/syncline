import { expect, test } from 'vitest';
import { longFingerprintOf } from '../../src/tables/fingerprint.ts';

// The schema fingerprint devices and the cloud compare: 64-bit FNV-1a as 16 hexadecimal digits, as the device core computes it.

test('the long fingerprint is 64-bit FNV-1a in 16 hexadecimal digits, leading zeros kept', () => {
  // Vectors of the FNV reference test suite; the last computed independently, its hash below 2^60.
  // @see http://www.isthe.com/chongo/src/fnv/test_fnv.c
  expect(['', 'a', 'foobar', 's0'].map(longFingerprintOf)).toEqual([
    'cbf29ce484222325',
    'af63dc4c8601ec8c',
    '85944171f73967e8',
    '08d8fe07b578cf96',
  ]);
});
