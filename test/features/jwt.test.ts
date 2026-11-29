import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from 'jose';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { type JwtOptions, jwtVerifier } from '../../src/features/jwt.ts';
import { eachHostile } from '../support/test-hostile.ts';

const secret = 'test-secret-at-least-32-bytes-long!!';
const hour = () => Math.floor(Date.now() / 1000) + 3600;

const hs256 = (claims: Record<string, unknown>, key = secret) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(key));

test('a token signed with the secret returns its claims, with expiresAt from exp in milliseconds', async () => {
  const exp = hour();
  expect(await jwtVerifier({ secret })(await hs256({ sub: 'u1', exp }))).toEqual({ sub: 'u1', exp, expiresAt: exp * 1000 });
});

test('a wrong signature, an expired token, a token without exp, and an unsigned token are refused with undefined', async () => {
  const verify = jwtVerifier({ secret });
  expect(await verify(await hs256({ sub: 'u1', exp: hour() }, 'another-secret-at-least-32-bytes!!!'))).toBeUndefined();
  expect(await verify(await hs256({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 60 }))).toBeUndefined();
  expect(await verify(await hs256({ sub: 'u1' }))).toBeUndefined();
  expect(await verify(new UnsecuredJWT({ sub: 'u1', exp: hour() }).encode())).toBeUndefined();
  const other = new TextEncoder().encode(secret);
  expect(await verify(await new SignJWT({ sub: 'u1', exp: hour() }).setProtectedHeader({ alg: 'HS384' }).sign(other))).toBeUndefined();
  // A token in an asymmetric algorithm, as a forger picks to reach a key type error.
  const { privateKey } = await generateKeyPair('ES256');
  expect(await verify(await new SignJWT({ sub: 'u1', exp: hour() }).setProtectedHeader({ alg: 'ES256' }).sign(privateKey))).toBeUndefined();
  expect(await verify('not a token')).toBeUndefined();
});

test('no clock difference is allowed: a token is refused from its exp on, and before its nbf', async () => {
  const now = 1_800_000_000;
  vi.useFakeTimers({ now: now * 1000 });
  try {
    const verify = jwtVerifier({ secret });
    expect(await verify(await hs256({ sub: 'u1', exp: now }))).toBeUndefined();
    expect(await verify(await hs256({ sub: 'u1', exp: now + 1 }))).toMatchObject({ sub: 'u1' });
    expect(await verify(await hs256({ sub: 'u1', exp: hour(), nbf: now + 1 }))).toBeUndefined();
    expect(await verify(await hs256({ sub: 'u1', exp: hour(), nbf: now }))).toMatchObject({ sub: 'u1' });
  } finally {
    vi.useRealTimers();
  }
});

test('an empty or missing secret throws when the verifier is built, rather than answering every request with a server error', () => {
  for (const options of [{ secret: '' }, {}])
    expect(() => jwtVerifier(options as JwtOptions)).toThrow('jwtVerifier needs a secret or a jwks URL');
  // Both would take HS256 alone with the key set, refusing every token.
  expect(() => jwtVerifier({ jwks: 'https://sync.test/jwks.json', issuer: 'i', secret } as unknown as JwtOptions)).toThrow('not both');
});

test('issuer and audience must match when given', async () => {
  const verify = jwtVerifier({ secret, issuer: 'https://auth.test', audience: 'app' });
  const exp = hour();
  expect(await verify(await hs256({ sub: 'u1', exp, iss: 'https://auth.test', aud: 'app' }))).toMatchObject({ sub: 'u1' });
  expect(await verify(await hs256({ sub: 'u1', exp, iss: 'https://other.test', aud: 'app' }))).toBeUndefined();
  expect(await verify(await hs256({ sub: 'u1', exp, iss: 'https://auth.test', aud: 'other' }))).toBeUndefined();
});

// A key set served over HTTP as Auth0, Clerk, Firebase, and Supabase serve theirs; status and body replace the next responses'.
const keys = await generateKeyPair('RS256');
const served: { requests: number; status: number; body?: string | undefined } = { requests: 0, status: 200 };
let server: Server;
let jwks: string;
/** The issuer of the key set's tokens: an identity provider such as Firebase signs every project's tokens with one key set. */
const issuer = 'https://securetoken.google.com/mine';

beforeAll(async () => {
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256' };
  server = createServer((_, response) => {
    served.requests += 1;
    response.writeHead(served.status, { 'Content-Type': 'application/json' }).end(served.body ?? JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  jwks = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const rs256 = (claims: Record<string, unknown>, kid = 'k1') =>
  new SignJWT({ iss: issuer, ...claims }).setProtectedHeader({ alg: 'RS256', kid }).sign(keys.privateKey);

test('a key set needs the issuer, and a token the same key set signed for another issuer is refused', async () => {
  for (const missing of [undefined, '', [], ['']])
    expect(() => jwtVerifier({ jwks, issuer: missing } as JwtOptions)).toThrow('jwtVerifier needs the issuer with jwks');
  const verify = jwtVerifier({ jwks, issuer });
  expect(await verify(await rs256({ sub: 'u1', exp: hour(), iss: 'https://securetoken.google.com/another' }))).toBeUndefined();
});

test('a token signed with a key from the key set returns its claims, fetching the key set once', async () => {
  const verify = jwtVerifier({ jwks, issuer });
  const before = served.requests;
  const exp = hour();
  expect(await verify(await rs256({ sub: 'u1', exp }))).toEqual({ iss: issuer, sub: 'u1', exp, expiresAt: exp * 1000 });
  expect(await verify(await rs256({ sub: 'u2', exp }))).toMatchObject({ sub: 'u2' });
  expect(served.requests - before).toBe(1);
});

test('a token whose key is not in the key set, or signed with the secret of another mode, is refused with undefined', async () => {
  const verify = jwtVerifier({ jwks, issuer });
  expect(await verify(await rs256({ sub: 'u1', exp: hour() }, 'unknown'))).toBeUndefined();
  expect(await verify(await hs256({ sub: 'u1', exp: hour() }))).toBeUndefined();
});

test('a key set that cannot be fetched or read throws, answering a server error rather than a bad token', async () => {
  served.status = 503;
  try {
    await expect(jwtVerifier({ jwks, issuer })(await rs256({ sub: 'u1', exp: hour() }))).rejects.toThrow();
  } finally {
    served.status = 200;
  }
  served.body = '{"not":"a key set"}';
  try {
    await expect(jwtVerifier({ jwks, issuer })(await rs256({ sub: 'u1', exp: hour() }))).rejects.toThrow();
  } finally {
    served.body = undefined;
  }
  await expect(jwtVerifier({ jwks: 'http://127.0.0.1:1/jwks.json', issuer })(await rs256({ sub: 'u1', exp: hour() }))).rejects.toThrow();
});

const names = (value: unknown) =>
  (typeof value === 'string' && value !== '') ||
  (Array.isArray(value) && value.length > 0 && value.every((each) => typeof each === 'string' && each !== ''));

test.for([
  { option: 'secret', base: {}, legal: (value: unknown) => typeof value === 'string' && value !== '', edges: [secret] },
  {
    option: 'jwks',
    base: { issuer: 'i' },
    legal: (value: unknown) => (typeof value === 'string' && URL.canParse(value)) || value instanceof URL,
    edges: ['https://sync.test/jwks.json', new URL('https://sync.test/jwks.json'), 'sync.test/jwks.json'],
  },
  { option: 'issuer', base: { secret }, legal: names, edges: ['i', ['i', 'j'], ['i', ''], [''], ['i', 1], [['i']]] },
  { option: 'audience', base: { secret }, legal: names, edges: ['app', ['app', 'web'], ['app', ''], ['']] },
] as const)(
  'jwtVerifier takes $option as documented and refuses any other value with an error naming it',
  async ({ option, base, legal, edges }) => {
    await eachHostile([...edges], (value) => {
      const build = () => jwtVerifier({ ...base, [option]: value } as unknown as JwtOptions);
      const required = option === 'secret' || option === 'jwks';
      if (legal(value) || (value === undefined && !required)) expect(build).not.toThrow();
      else expect(build).toThrow(option);
    });
  },
);
