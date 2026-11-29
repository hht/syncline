import { SignJWT } from 'jose';
import { jwtVerifier } from 'syncline/cloudflare/jwt';
import type { User } from './definition.ts';

// Tokens are JWTs your sign-in endpoint signs with HS256 under a secret it shares with the Worker. With an identity provider such as
// Auth0, Clerk, Firebase, or Supabase, verify against its key set and issuer instead:
// jwtVerifier({ jwks: '<its JWKS URL>', issuer: '<its issuer>' }).

/** Signs a token for user; tests and your sign-in endpoint call it. */
export function signToken({ expiresAt, ...user }: User, secret: string) {
  return new SignJWT(user)
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(new TextEncoder().encode(secret));
}

/** Returns the user a token was signed for, or undefined when the signature does not match or the token has expired. */
export async function verifyToken(token: string, secret: string): Promise<User | undefined> {
  return jwtVerifier<Omit<User, 'expiresAt'>>({ secret })(token);
}
