import fc from 'fast-check';
import { expect, test } from 'vitest';
import { fitsBytes, utf8Bytes } from '../../src/protocol/size.ts';

// Platform ceilings count UTF-8 bytes, which a character takes one to three of, and a surrogate pair four.

test('fitsBytes holds exactly when the text takes at most limit UTF-8 bytes', () => {
  // Limits around the text's length and its byte count, so both comparisons meet their edges.
  const text = fc.string({ unit: 'binary', maxLength: 8 });
  fc.assert(
    fc.property(text, fc.integer({ min: -2, max: 2 }), fc.boolean(), (text, offset, byLength) => {
      const limit = (byLength ? text.length : utf8Bytes(text)) + offset;
      expect(fitsBytes(text, limit)).toBe(new TextEncoder().encode(text).length <= limit);
    }),
  );
});
