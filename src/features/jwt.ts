import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyOptions, jwtVerify } from 'jose';

/**
 * How a sync request's token is checked when it is a JWT: verifies the signature against a key set fetched from a URL (Auth0, Clerk,
 * Firebase, Supabase) or against a shared secret (HS256 tokens the integrator signs), then the expiry, issuer, and audience, with jose.
 * A token that fails is refused; a key set that cannot be fetched throws, so an outage of the identity provider answers 500 and shows
 * in the Worker's logs as the server error it is, rather than 401, which reads as a bad token. Devices retry either.
 * What it should not know: how claims map to a space or to buckets, or how requests are forwarded.
 * @see https://github.com/panva/jose/blob/v6.2.18/docs/jwt/verify/functions/jwtVerify.md
 * @see https://github.com/panva/jose/blob/v6.2.18/docs/jwks/remote/functions/createRemoteJWKSet.md
 */

/**
 * Where the verification keys come from, and the issuer and audience a token must name when given. A key set needs the issuer: an
 * identity provider may sign every customer's tokens with one key set, as Firebase does, and the issuer names yours.
 */
export type JwtOptions = (
  | { jwks: string | URL; issuer: string | string[]; secret?: never }
  | { secret: string; issuer?: string | string[]; jwks?: never }
) & { audience?: string | string[] };

/** Errors that mean the token itself is unacceptable; every other error is the key set's or the runtime's. */
const refusals = [
  errors.JWTClaimValidationFailed,
  errors.JWTExpired,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

/**
 * Throws when the verifier is built, rather than failing or accepting every request: a secret left unset in the environment, a key set
 * that would accept tokens it signed for others, or an option of another type.
 */
function checkOptions({ jwks, secret, issuer, audience }: JwtOptions) {
  if (jwks === undefined && !secret) throw new Error('jwtVerifier needs a secret or a jwks URL');
  // Both, as from a caller without type checking, would take HS256 alone with the key set and refuse every token.
  if (jwks !== undefined && secret !== undefined) throw new Error('jwtVerifier takes a secret or a jwks URL, not both');
  if (jwks !== undefined && [issuer ?? []].flat().filter(Boolean).length === 0)
    throw new Error("jwtVerifier needs the issuer with jwks: an identity provider may sign every customer's tokens with one key set");
  // Another type would be encoded as its text, such as a secret of "undefined" or "NaN" from an environment variable gone wrong.
  if (secret !== undefined && typeof secret !== 'string') throw new TypeError('jwtVerifier secret must be a string');
  if (jwks !== undefined && !(jwks instanceof URL || (typeof jwks === 'string' && URL.canParse(jwks))))
    throw new TypeError('jwtVerifier jwks must be a URL');
  const name = (value: unknown) => typeof value === 'string' && value !== '';
  const names = (value: unknown) => value === undefined || name(value) || (Array.isArray(value) && value.length > 0 && value.every(name));
  if (!names(issuer)) throw new TypeError('jwtVerifier issuer must be a non-empty string or a non-empty array of them');
  if (!names(audience)) throw new TypeError('jwtVerifier audience must be a non-empty string or a non-empty array of them');
}

/**
 * Returns a `verify` function for `forward` and `forwardShared`'s token check: it resolves to the token's claims with `expiresAt`, its
 * `exp` in epoch milliseconds, or to `undefined` when the signature, expiry, issuer, or audience does not match or `exp` is missing. It
 * rejects when the key set cannot be fetched. With `jwks`, create it once, outside `fetch`, so the cached key set is shared: jose
 * fetches it again after 10 minutes, and at most every 30 seconds for a token signed with a key it does not hold. A token without a
 * `kid` is refused when several keys of the key set match it.
 * `Claims` is the claims' type you expect, which is not checked at run time, as with jose's `jwtVerify`.
 */
export function jwtVerifier<Claims extends object = JWTPayload>(options: JwtOptions) {
  checkOptions(options);
  const { issuer, audience } = options;
  // A secret takes HS256 alone: other algorithms would fail on the key type with an error that is not a refusal.
  const checks: JWTVerifyOptions = {
    requiredClaims: ['exp'],
    ...(issuer !== undefined && { issuer }),
    ...(audience !== undefined && { audience }),
    ...(options.secret !== undefined && { algorithms: ['HS256'] }),
  };
  const keys = options.jwks !== undefined ? createRemoteJWKSet(new URL(options.jwks)) : new TextEncoder().encode(options.secret);
  return async (token: string): Promise<(Claims & JWTPayload & { expiresAt: number }) | undefined> => {
    try {
      // Two identical calls: each resolves a different overload of jwtVerify, which takes neither key type as a union.
      const { payload } = await (typeof keys === 'function'
        ? jwtVerify<Claims>(token, keys, checks)
        : jwtVerify<Claims>(token, keys, checks));
      return { ...payload, expiresAt: (payload.exp as number) * 1000 };
    } catch (error) {
      if (refusals.some((refusal) => error instanceof refusal)) return undefined;
      throw error;
    }
  };
}
