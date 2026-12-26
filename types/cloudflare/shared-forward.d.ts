import { WorkerEntrypoint } from 'cloudflare:workers';
import { type Bucket } from '../cloud/buckets.ts';
import type { BucketRules } from '../cloud/rules.ts';
import type { Subscribed } from '../cloud/shared.ts';
import type { Schema } from '../tables/table-definitions.ts';
/**
 * Handles shared space requests in entry Workers:
 * validates protocol version and identity, normalizes bucket subscriptions from rules, routes WebSockets randomly to broadcast shards,
 * and reconstructs canonical URLs for HTTP pulls routed through cached {@link SynclineSharedEntry}.
 */
/** Authenticated identity verified for a shared space: subscribed buckets and expiry epoch milliseconds. */
export type SharedIdentity = {
    buckets: Bucket[];
    expiresAt: number;
};
export declare const subscriptionHeader = "Syncline-Subscription";
export declare const subHeader = "Syncline-Sub";
export declare const nextHeader = "Syncline-Next";
/** Returns the deterministic broadcast shard name: spaceName#shardIndex. */
export declare const shardName: (space: string, index: number) => string;
/**
 * Returns a definition's broadcast shard count: the entry routes devices among these shards and the space fans out to all of them.
 * Throws unless it is a positive integer of at most maxShards: the entry draws a shard below the count, while the space fans out to as
 * many as an array of that length holds, so another count routes devices to a shard that receives no rounds, or fans out to none.
 */
export declare function shardCount({ shards }: Pick<SharedDefinition, 'shards'>): number;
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
export type EntryProps = {
    space: string;
} & Subscribed;
type Route<Broadcast extends Rpc.DurableObjectBranded> = {
    entry: (options: {
        props: EntryProps;
    }) => {
        fetch(request: Request): Promise<Response>;
    };
    broadcast: DurableObjectNamespace<Broadcast>;
    space: string;
    definition: SharedDefinition;
};
/**
 * Entry Worker router for shared spaces: compiles the authenticated identity into a subscription against the bucket rules
 * (throwing if invalid or over the byte limit, indicating a bug in `verify` or a need to re-partition buckets),
 * routes WebSockets to a random broadcast shard, and strips `Authorization` (which bypasses cache) on HTTP pulls before calling the cached entrypoint.
 * Pass `entry` as `ctx.exports.X` itself, which this calls with the subscription as `props`: `ctx.exports.X.fetch(request, { props })` does not forward `props`.
 */
export declare function forwardShared<Broadcast extends Rpc.DurableObjectBranded>(request: Request, route: Route<Broadcast>, verify: (token: string) => Promise<SharedIdentity | undefined>): Promise<Response>;
/** Cached entrypoint for shared space pulls keyed by URL path, query params, and subscription props. */
export declare abstract class SynclineSharedEntry<Env = unknown> extends WorkerEntrypoint<Env, EntryProps> {
    /** Returns the Durable Object namespace for the shared space. */
    protected abstract shared(): DurableObjectNamespace;
    fetch(request: Request): Promise<Response>;
}
/** Extracts canonical subscription and hash from forwarded request headers, or undefined if missing. */
export declare function subscribedOf(request: Request): Subscribed | undefined;
export {};
//# sourceMappingURL=shared-forward.d.ts.map