import { type Cookie, type PullRange } from './messages.ts';
/**
 * Request formatting for HTTP pulls and WebSocket connections.
 * Shared space pulls use HTTP GET with all request parameters encoded into query strings for edge caching.
 * Private space pulls bypass the CDN cache using HTTP POST with JSON request bodies to avoid 16 KB URL limits from client ID lists.
 * WebSocket connection URLs carry protocol version and cookie query parameters.
 * @see https://doc.replicache.dev/reference/server-pull
 * @see https://developers.cloudflare.com/workers/platform/limits/
 */
/**
 * Pull request parameters.
 * Cookie specifies the local cookie (null before initial sync), and cursor carries pagination resume tokens.
 * Shared spaces carry landed subscriptions, atLeast version floors, and incarnation tokens.
 * Private spaces carry refetch flags, checksum parameters, range pulls, and client sequence boundaries.
 */
export type PullRequest = {
    cookie: Cookie | null;
    cursor?: string;
    landed?: string;
    atLeast?: number;
    incarnation?: number;
    refetch?: true;
    checksum?: string;
    checksumRows?: number;
    ranges?: PullRange[];
    clients?: string[];
    earliest?: Record<string, number>;
};
/**
 * The pull a device sends after an intermediate chunk answering `request`, whose `next` is `cursor`: the same request resuming at the
 * cursor, without what only starts a pull (a refetch, ranges to rescan, a version floor, an incarnation). A streamed pull answers it
 * without the device sending it, and the device reads that answer only when the pull it would send is this one.
 */
export declare function continued({ refetch, ranges, atLeast, incarnation, ...request }: PullRequest, cursor: string): PullRequest;
type QueryRequest = Pick<PullRequest, 'cookie' | 'cursor' | 'landed' | 'atLeast' | 'incarnation'>;
/** Builds a pull or WebSocket connection URL with protocol version and request query parameters. */
export declare function pullURL(url: string, { cookie, cursor, landed, atLeast, incarnation }?: QueryRequest): string;
/** Parses shared space pull query parameters, rejecting unrecognized parameters to protect CDN cache keys. */
export declare function parsePullRequest(url: URL): QueryRequest;
/** Parses a private space HTTP pull request body, rejecting unrecognized or malformed properties. */
export declare function parsePullBody(text: string): PullRequest;
export {};
//# sourceMappingURL=pull-url.d.ts.map