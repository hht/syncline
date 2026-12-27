import { type Cookie, type Poke } from '../protocol/messages.ts';
import { type Events } from './events.ts';
import { type Socket, type Sockets } from './server.ts';
import type { Round, Subscribed } from './shared.ts';
/**
 * Default number of broadcast shards. Every server write calls each shard and waits for all of them, so the default stays small:
 * about 16,000 connections at 1,000 per shard. Measured on Cloudflare, a one-row write took 38 ms with 16 shards and 259 ms with
 * 128, and a round reaching all the connections of one shard added 20 ms to the write at 250 connections, 40 ms at 500, and 72 ms
 * at 1,000. A round reaching none of them added 6 to 13 ms at 1,000, and 35 to 43 ms with subscriptions near their size limit, as it
 * writes the record of each.
 */
export declare const defaultShards = 16;
/**
 * Most broadcast shards: a server write calls every shard in one invocation, and Cloudflare allows 10,000 subrequests per invocation
 * unless the Worker raises it, so more shards would fail every server write.
 * @see https://developers.cloudflare.com/workers/platform/limits/#subrequests
 */
export declare const maxShards = 10000;
/**
 * Maximum characters of the notices of one round across the shard: each connection copies the message on send, so subscriptions whose
 * notice characters × connection count exceed what is left of this budget get hints instead, to keep memory within platform limits (128 MB per object).
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const noticeBudget = 16000000;
/**
 * Target reconnection rate (devices per second) after simultaneous disconnects (e.g. deployment restarting all objects):
 * the soft limit for an object is 1,000 requests per second, reserving half for other requests.
 * Messages sent to devices include a reconnect spread window: connected devices ÷ this rate.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const reconnectRate = 500;
/** Builds a notification for a subscription in this round; returns undefined if the round carries no rows (requiring a hint). */
export declare function noticeFor(round: Round, { subscription, sub }: Subscribed): Poke | undefined;
export declare class Broadcast<S extends Socket> {
    #private;
    /** Constructs a shard broadcaster; `latest` fetches the latest round from the shared space (empty round at head), and `events` handles closed sockets. */
    constructor(sockets: Sockets<S>, latest: () => Promise<Round>, events?: Events);
    /**
     * Accepts a new connection: registers it for pushes (rounds arriving during queries push hints before catch-up completes),
     * then fetches the latest round for catch-up, applying the result only to this connection (Connect, Answer, and QueryFail in model/Fanout.tla).
     * `cookie` is the connection URL cookie (parsed by caller), and `subscribed` is derived from the token at the entry point.
     * Accepts the socket before closing: unaccepted WebSockets cannot be closed in workerd.
     */
    accept(socket: S, cookie: Cookie | null, expiresAt: number, subscribed: Subscribed): Promise<void>;
    /**
     * Processes a shared space round (ArriveChained and ArriveUnchained in model/Fanout.tla): if unchained (distinct incarnation, base version newer than known cookie,
     * or nothing known and the round is empty or of another incarnation than a connection was told of),
     * queries the latest round, records it unless a newer one arrived meanwhile, and pushes hints to every connection; throws if the query fails (prompting shared space retry with backoff).
     * If chained and newer, pushes to every connection and updates the known round; drops retransmissions and late arrivals not newer than
     * the known round (a shard that lost it chains a late arrival instead, LateRounds in model/Fanout.tla).
     * Updates state only after pushing: on partial push failure, the shared space retry still delivers to remaining connections without skipping.
     */
    notify(round: Round): Promise<void>;
    /** Closes expired connections (Expire in model/Shared.tla) and returns the earliest expiration timestamp among open connections (or undefined if none): used to schedule the next upkeep alarm. */
    closeExpired(): number | undefined;
    /** Devices never push writes to broadcast shards: close connection immediately upon receiving a message. */
    receive(socket: S): void;
}
//# sourceMappingURL=broadcast.d.ts.map