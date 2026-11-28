import fc from 'fast-check';
import { expect, test } from 'vitest';
import { within } from '../../src/cloud/batches.ts';

// How many rows a read fetches by their byte sizes: each row whose preceding rows total less than the budget, and always the first.

test('within takes the first row, and each further row while the rows before it total less than a positive budget', () => {
  fc.assert(
    fc.property(fc.array(fc.nat(4), { maxLength: 6 }), fc.integer({ min: 1, max: 12 }), (sizes, budget) => {
      let taken = 0;
      while (taken < sizes.length && (taken === 0 || sizes.slice(0, taken).reduce((sum, size) => sum + size, 0) < budget)) taken += 1;
      expect(
        within(
          sizes.map((bytes) => ({ bytes })),
          budget,
        ),
      ).toBe(taken);
    }),
  );
});
