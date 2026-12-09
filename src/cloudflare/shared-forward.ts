import { WorkerEntrypoint } from 'cloudflare:workers';
import { defaultShards, maxShards } from '../cloud/broadcast.ts';
import { type Bucket, Buckets, subscriptionHash } from '../cloud/buckets.ts';
import { streamAnswers } from '../cloud/limits.ts';
import { canonicalPosition } from '../cloud/position.ts';
import type { BucketRules } from '../cloud/rules.ts';
import type { Subscribed } from '../cloud/shared.ts';
import { framesType } from '../protocol/frames.ts';
import { continued, type PullRequest, parsePullRequest, pullURL } from '../protocol/pull-url.ts';
import { tablesOf } from '../tables/declaration.ts';
import type { Schema } from '../tables/table-definitions.ts';
import { admit, expiresHeader } from './forward.ts';
import { isSocket, withoutToken } from './requests.ts';

/**
 * Handles shared space requests in entry Workers:
 * validates protocol version and identity, normalizes bucket subscriptions from rules, routes WebSockets randomly to broadcast shards,
 * and reconstructs canonical URLs for HTTP pulls routed through cached {@link SynclineSharedEntry}.
 */

/** Authenticated identity verified for a shared space: subscribed buckets and expiry epoch milliseconds. */
export type SharedIdentity = { buckets: Bucket[]; expiresAt: number };

// Headers carrying the canonical subscription JSON and SHA-256 digest forwarded to Durable Objects.
export const subscriptionHeader = 'Syncline-Subscription';
export const subHeader = 'Syncline-Sub';
// Header naming the cursor an intermediate chunk leads to, URI-encoded as a cursor holds row keys of any text, set by the shared space
// for the entry to chain the pull that follows.
export const nextHeader = 'Syncline-Next';

/** Returns the deterministic broadcast shard name: spaceName#shardIndex. */
export const shardName = (space: string, index: number) => `${space}#${index}`;

/**
 * Returns a definition's broadcast shard count: the entry routes devices among these shards and the space fans out to all of them.
 * Throws unless it is a positive integer of at most maxShards: the entry draws a shard below the count, while the space fans out to as
 * many as an array of that length holds, so another count routes devices to a shard that receives no rounds, or fans out to none.
 */
export function shardCount({ shards = defaultShards }: Pick<SharedDefinition, 'shards'>) {
  if (!(Number.isInteger(shards) && shards > 0 && shards <= maxShards))
    throw new Error(`shards must be a positive integer of at most ${maxShards}: ${String(shards)}`);
  return shards;
}

/** Configuration for a shared space shared across entry Workers and {@link SynclineSharedSpace}. */
export type SharedDefinition = {
  /** Synced tables (table name -> Drizzle table). */
  schema: Schema;
  /** Bucket rules mapping rule names to covered tables and conditions. */
  rules: BucketRules;
  /** Broadcast shard count, default 16: about 1,000 connections each; every server write calls each shard. */
  shards?: number;
  /** Chunk boundary row threshold. */
  chunkRows?: number;
};

/** Props passed to cached entrypoints: space name and normalized subscription. */
export type EntryProps = { space: string } & Subscribed;

// Routing options passed to forwardShared: cached entrypoint, broadcast namespace, space name, and definition.
type Route<Broadcast extends Rpc.DurableObjectBranded> = {
  entry: (options: { props: EntryProps }) => { fetch(request: Request): Promise<Response> };
  broadcast: DurableObjectNamespace<Broadcast>;
  space: string;
  definition: SharedDefinition;
};

// Caches parsed bucket rules per SharedDefinition instance.
const parsed = new WeakMap<SharedDefinition, Buckets>();

function bucketsOf(definition: SharedDefinition) {
  const known = parsed.get(definition);
  if (known) return known;
  const buckets = new Buckets(tablesOf(definition.schema, 'schema'), definition.rules);
  parsed.set(definition, buckets);
  return buckets;
}

/**
 * Entry Worker router for shared spaces: compiles the authenticated identity into a subscription against the bucket rules
 * (throwing if invalid or over the byte limit, indicating a bug in `verify` or a need to re-partition buckets),
 * routes WebSockets to a random broadcast shard, and strips `Authorization` (which bypasses cache) on HTTP pulls before calling the cached entrypoint.
 * Pass `entry` as `ctx.exports.X` itself, which this calls with the subscription as `props`: `ctx.exports.X.fetch(request, { props })` does not forward `props`.
 */
export function forwardShared<Broadcast extends Rpc.DurableObjectBranded>(
  request: Request,
  route: Route<Broadcast>,
  verify: (token: string) => Promise<SharedIdentity | undefined>,
) {
  // Checked on every request, before the token: a route of another shape would send devices to a space or shard named otherwise
  const { space, entry, broadcast } = route;
  if (!(typeof space === 'string' && space !== '' && space.isWellFormed()))
    throw new TypeError(`forwardShared route space must be non-empty well-formed text: ${JSON.stringify(String(space))}`);
  if (typeof entry !== 'function') throw new TypeError('forwardShared route entry must be ctx.exports of a SynclineSharedEntry class');
  if (typeof broadcast?.getByName !== 'function') throw new TypeError('forwardShared route broadcast must be a Durable Object namespace');
  return admit(request, verify, (identity) => routed(request, route, identity));
}

async function routed<Broadcast extends Rpc.DurableObjectBranded>(request: Request, route: Route<Broadcast>, identity: SharedIdentity) {
  const subscription = bucketsOf(route.definition).subscribe(identity.buckets);
  const subscribed = { subscription, sub: await subscriptionHash(subscription) };
  if (isSocket(request)) {
    const forwarded = withoutToken(request);
    forwarded.headers.set(expiresHeader, String(identity.expiresAt));
    forwarded.headers.set(subscriptionHeader, JSON.stringify(subscription));
    forwarded.headers.set(subHeader, subscribed.sub);
    const shard = Math.floor(Math.random() * shardCount(route.definition));
    return route.broadcast.getByName(shardName(route.space, shard)).fetch(forwarded);
  }
  // HTTP pulls (GET only): rebuilds canonical URLs with sorted query parameters and canonical cursor to maximize cache hit rates.
  // @see https://developers.cloudflare.com/workers/cache/cache-keys/
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const target = new URL(request.url);
  const cache = route.entry({ props: { space: route.space, ...subscribed } });
  if (typeof cache?.fetch !== 'function')
    throw new TypeError('forwardShared route entry must be ctx.exports of a SynclineSharedEntry class');
  const fetchPull = (pull: PullRequest) => cache.fetch(new Request(pullURL(`${target.origin}${target.pathname}`, canonical(pull))));
  const pull = parsePullRequest(target);
  const cached = await fetchPull(pull);
  // Cache by subscription behind the entry: downstream caches key by URL alone, so prevent intermediate caching with no-store.
  // @see https://www.rfc-editor.org/rfc/rfc9111#section-5.2.2.5
  const streams = holdsFrames(cached);
  const response = new Response(streams ? chained(cached, pull, fetchPull, identity.expiresAt) : cached.body, cached);
  // The first answer's length is not the stream's, and the cursor the space names for chaining stays here
  if (streams) for (const name of ['Content-Length', nextHeader]) response.headers.delete(name);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/** The pull with its cursor canonical, so equal positions share a cache entry; an unrecognized cursor passes unchanged, for the space to answer with a reset. */
function canonical(pull: PullRequest): PullRequest {
  return pull.cursor === undefined ? pull : { ...pull, cursor: canonicalPosition(pull.cursor) ?? pull.cursor };
}

/** Whether a response is a successful one of frames. */
const holdsFrames = (response: Response): response is Response & { body: ReadableStream<Uint8Array> } =>
  response.status === 200 && response.body !== null && response.headers.get('Content-Type') === framesType;

/**
 * The body of `first`, the answer to `pull`, followed after each intermediate chunk by the answer to the pull the device sends next
 * ({@link continued}), up to `streamAnswers` answers: each is fetched through the cache as the device would fetch it, so a chunk is
 * still one cache entry every device shares, and each is fetched while the one before is read. Ends between answers when a chained
 * fetch fails or answers with anything but frames, or once the token expires (`expiresAt`, epoch milliseconds), and the device sends
 * that pull itself; a body breaking partway breaks the stream, failing the device's pull, which it retries with backoff.
 */
function chained(
  first: Response & { body: ReadableStream<Uint8Array> },
  pull: PullRequest,
  fetchPull: (pull: PullRequest) => Promise<Response>,
  expiresAt: number,
) {
  let answers = 1;
  let reader = first.body.getReader();
  // The answer fetched ahead: the pull it answers, and the response, or undefined when fetching it failed
  type Ahead = { pull: PullRequest; response: Promise<Response | undefined> };
  const after = (response: Response, answered: PullRequest): Ahead | undefined => {
    const next = response.headers.get(nextHeader);
    // Access ends when the token expires, as an expired connection closes
    if (next === null || answers >= streamAnswers || Date.now() >= expiresAt) return undefined;
    const following = continued(answered, decodeURIComponent(next));
    return { pull: following, response: fetchPull(following).catch(() => undefined) };
  };
  let ahead = after(first, pull);
  // Set once the device lets go: a read under way when it does then cancels the answer it was waiting for, rather than reading it
  let cancelled = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        for (;;) {
          const part = await reader.read().catch(async (error: unknown) => {
            // A body breaking cuts the device inside a frame, which fails its pull: the answer fetched ahead is not read
            await (await ahead?.response)?.body?.cancel().catch(() => undefined);
            throw error;
          });
          if (!part.done) return controller.enqueue(part.value);
          const taken = ahead;
          const response = await taken?.response;
          if (cancelled || !(taken && response && holdsFrames(response))) {
            // Cancelling a body that broke fails with how it broke, which ends nothing more
            await response?.body?.cancel().catch(() => undefined);
            return cancelled ? undefined : controller.close();
          }
          answers += 1;
          reader = response.body.getReader();
          ahead = after(response, taken.pull);
        }
      },
      async cancel(reason) {
        cancelled = true;
        await reader.cancel(reason).catch(() => undefined);
        await (await ahead?.response)?.body?.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Cached entrypoint for shared space pulls keyed by URL path, query params, and subscription props. */
export abstract class SynclineSharedEntry<Env = unknown> extends WorkerEntrypoint<Env, EntryProps> {
  /** Returns the Durable Object namespace for the shared space. */
  protected abstract shared(): DurableObjectNamespace;

  override fetch(request: Request) {
    // ctx.exports.X.fetch(request, { props }) drops props: the pull would have no subscription, and its cache entry no key to split on.
    if (this.ctx.props.subscription === undefined)
      throw new Error(
        'SynclineSharedEntry received no props: reach it through forwardShared with entry ctx.exports.X, not ctx.exports.X.fetch',
      );
    const forwarded = new Request(request);
    forwarded.headers.set(subscriptionHeader, JSON.stringify(this.ctx.props.subscription));
    forwarded.headers.set(subHeader, this.ctx.props.sub);
    return this.shared().getByName(this.ctx.props.space).fetch(forwarded);
  }
}

/** Extracts canonical subscription and hash from forwarded request headers, or undefined if missing. */
export function subscribedOf(request: Request): Subscribed | undefined {
  const subscription = request.headers.get(subscriptionHeader);
  const sub = request.headers.get(subHeader);
  return subscription === null || sub === null ? undefined : { subscription: JSON.parse(subscription) as string[], sub };
}
