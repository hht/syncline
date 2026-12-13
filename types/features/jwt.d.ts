import { type JWTPayload } from 'jose';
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
export type JwtOptions = ({
    jwks: string | URL;
    issuer: string | string[];
    secret?: never;
} | {
    secret: string;
    issuer?: string | string[];
    jwks?: never;
}) & {
    audience?: string | string[];
};
/**
 * Returns a `verify` function for `forward` and `forwardShared`'s token check: it resolves to the token's claims with `expiresAt`, its
 * `exp` in epoch milliseconds, or to `undefined` when the signature, expiry, issuer, or audience does not match or `exp` is missing. It
 * rejects when the key set cannot be fetched. With `jwks`, create it once, outside `fetch`, so the cached key set is shared: jose
 * fetches it again after 10 minutes, and at most every 30 seconds for a token signed with a key it does not hold. A token without a
 * `kid` is refused when several keys of the key set match it.
 * `Claims` is the claims' type you expect, which is not checked at run time, as with jose's `jwtVerify`.
 */
export declare function jwtVerifier<Claims extends object = JWTPayload>(options: JwtOptions): (token: string) => Promise<(Claims & JWTPayload & {
    expiresAt: number;
}) | undefined>;
//# sourceMappingURL=jwt.d.ts.map