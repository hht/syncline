import { subprotocol } from '../protocol/messages.ts';
import { parsePullRequest } from '../protocol/pull-url.ts';
import { protocolVersion, versionConflict, versionMismatch, versionParam } from '../protocol/version.ts';
import { schemaHeader } from '../tables/declaration.ts';
import { isSocket, tokenOf, withoutToken } from './requests.ts';

/**
 * Handles sync requests in entry Workers: validates protocol version and identity, forwarding valid requests to the destination space.
 */

/** Authenticated identity verified by an entry Worker: target space name and expiry epoch milliseconds. */
export type Identity = { space: string; expiresAt: number };

// Places expiry and space name in forwarded request headers: Durable Objects have no public IP and rely on entry Workers to set them.
// Avoids RPC since WebSocket instances cannot cross RPC boundaries (DataCloneError).
export const expiresHeader = 'Syncline-Expires';
export const spaceHeader = 'Syncline-Space';

/** Parses a numeric header (e.g. expiry epoch ms) forwarded by the entry Worker, returning undefined if missing or non-finite. */
export function numberHeader(request: Request, name: string) {
  const text = request.headers.get(name);
  const value = text === null || text.trim() === '' ? Number.NaN : Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Rejects a request of another protocol version than this release's: returns 409 for an HTTP pull, and accepts and closes a WebSocket
 * with versionMismatch; returns undefined for this release's version. Entry Workers and Durable Objects each check it, as a gradual
 * deployment can route a request through an entry Worker of one release to an object of another.
 * @see https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/
 */
export function versionRejected(request: Request) {
  if (new URL(request.url).searchParams.get(versionParam) === String(protocolVersion)) return undefined;
  // Not stored by the cache in front of a shared space, which would keep answering it after the object is upgraded.
  if (!isSocket(request))
    return new Response(String(protocolVersion), { status: versionConflict, headers: { 'Cache-Control': 'no-store' } });
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(versionMismatch, String(protocolVersion));
  return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': subprotocol } });
}

/**
 * Lets web pages on any origin pull: answers the browser's preflight (pulls carry the token in `Authorization`, and may carry a JSON body
 * and the schema fingerprint), and allows any origin to read every HTTP response, rejections included, so devices see their status and
 * body. Any origin is safe because the token travels in a header, never in cookies the browser would attach by itself. WebSocket
 * upgrades pass unchanged: browsers apply no CORS to them. Pulls use only GET and POST, which need no `Access-Control-Allow-Methods`.
 * @see https://fetch.spec.whatwg.org/#http-cors-protocol
 */
async function crossOrigin(request: Request, handle: () => Promise<Response>) {
  if (request.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': `Authorization, Content-Type, ${schemaHeader}`,
        'Access-Control-Max-Age': '7200',
      },
    });
  const response = await handle();
  if (response.webSocket) return response;
  const allowed = new Response(response.body, response);
  allowed.headers.set('Access-Control-Allow-Origin', '*');
  return allowed;
}

/**
 * Shared admission pipeline for sync entry points, open to pages on any origin ({@link crossOrigin}):
 * validates protocol version (rejecting mismatches), authenticates tokens via verify (returning 401 on failure or when `expiresAt` has
 * passed; throwing if `expiresAt` is not a positive finite number, an integrator error), and parses pull URL query parameters (returning 400 on malformed
 * queries without waking the Durable Object), then hands the request's identity to `admitted`.
 */
export function admit<T extends { expiresAt: number }>(
  request: Request,
  verify: (token: string) => Promise<T | undefined>,
  admitted: (identity: T) => Promise<Response>,
) {
  return crossOrigin(request, async () => {
    const identity = await identify(request, verify);
    return identity instanceof Response ? identity : admitted(identity);
  });
}

/** The request's verified identity, or the response rejecting it. */
async function identify<T extends { expiresAt: number }>(
  request: Request,
  verify: (token: string) => Promise<T | undefined>,
): Promise<T | Response> {
  const rejected = versionRejected(request);
  if (rejected) return rejected;
  const url = new URL(request.url);
  const token = tokenOf(request);
  const identity = token ? await verify(token) : undefined;
  // Handle null returns from JavaScript verify callbacks as unauthenticated.
  if (identity === undefined || identity === null) return new Response(null, { status: 401 });
  // Cloudflare refuses an alarm at 0 or before, which a shared space sets to close the connection when it expires.
  if (!(Number.isFinite(identity.expiresAt) && identity.expiresAt > 0))
    throw new Error(`verify returned expiresAt ${String(identity.expiresAt)}: expiresAt must be a positive finite number`);
  // A connection would close as expired at once: an HTTP pull must not serve what the connection refuses.
  if (Date.now() >= identity.expiresAt) return new Response(null, { status: 401 });
  try {
    parsePullRequest(url);
  } catch {
    return new Response(null, { status: 400 });
  }
  return identity;
}

/** Forwards authenticated sync requests from the entry Worker to the corresponding private space Durable Object. */
export function forward<Space extends Rpc.DurableObjectBranded>(
  request: Request,
  namespace: DurableObjectNamespace<Space>,
  verify: (token: string) => Promise<Identity | undefined>,
) {
  return admit(request, verify, async (identity) => {
    const { space } = identity;
    // The space reaches the object in a header, which refuses NUL, CR, and LF, drops leading and trailing spaces and tabs, and
    // replaces a lone surrogate: the object would serve another space than the one routed to.
    if (!(typeof space === 'string' && space !== '' && space.isWellFormed() && !/^[ \t]|[ \t]$|[\0\r\n]/.test(space)))
      throw new Error(
        `verify returned space ${JSON.stringify(String(space))}: a space name must be well-formed non-empty text without NUL, CR, LF, or leading or trailing spaces and tabs`,
      );
    const forwarded = withoutToken(request);
    forwarded.headers.set(expiresHeader, String(identity.expiresAt));
    forwarded.headers.set(spaceHeader, space);
    return namespace.getByName(space).fetch(forwarded);
  });
}
