import fc from 'fast-check';
import { expect, test } from 'vitest';
import { type Cookie, sameCookie } from '../../src/protocol/messages.ts';

// Cookies name one commit of one history: two are the same only when both their version and their nonce are.

test('sameCookie holds exactly when both cookies are absent, or both hold the same version and the same nonce', () => {
  // Small numbers, so versions and nonces often coincide.
  const cookie = fc.option(fc.record({ version: fc.nat(2), nonce: fc.nat(2) }), { nil: null });
  fc.assert(
    fc.property(cookie, cookie, (a: Cookie | null, b: Cookie | null) => {
      expect(sameCookie(a, b)).toBe(a === null || b === null ? a === b : a.version === b.version && a.nonce === b.nonce);
    }),
  );
});
