import { type Cookie } from '../protocol/messages.ts';
import type { Round } from './shared.ts';
/** Version acknowledged by all shards, with the shards that acknowledged it. */
export type Confirmed = {
    cookie: Cookie;
    shards: readonly string[];
};
/** Host environment for fanout: shard list, head cookie, round builder, delivery, failure reporter, and confirmed version persistence. */
type Host = {
    shards: readonly string[];
    head: () => Cookie;
    /** Builds a round from `from` to `head` (`from` is null when no rounds have been sent yet; emits an empty round from `head` so shards learn the incarnation). */
    round: (from: Cookie | null, head: Cookie) => Round;
    /** Sends a round to a shard: resolving indicates delivery, throwing indicates failure. */
    send: (shard: string, round: Round) => Promise<void>;
    /** Reports a failed delivery to a shard. */
    failed: (shard: string, error: unknown) => void;
    /**
     * Called when all shards have confirmed through `head`: the persisted state is provided back to constructor on next startup.
     * Runs synchronously with all-shards-confirmed check to avoid race conditions with intervening writes.
     */
    confirmed: (state: Confirmed) => void;
};
/**
 * Fans out shared-space head updates to all broadcast shards (following Send(s) and Ack in model/Fanout.tla, running independently per shard):
 * sends changes from each shard's last acknowledged version to head; advances only on successful delivery, leaving failures for retry;
 * limits in-flight traffic to at most one round per shard at a time, queuing at most one subsequent round (which samples head at send time,
 * including all commits prior to dispatch); a stalled shard delays the delivery of no other shard, yet a caller awaiting delivery
 * waits for it to time out, and a round queued behind it waits for two such timeouts.
 * When all shards acknowledge the current head, notifies confirmed (for storage persistence) and advances baseline.
 * What this module should not know: shard implementation details, transport protocols, timeout thresholds, persistence storage mechanisms, or scheduling timers.
 */
export declare class Fanout {
    #private;
    /**
     * Constructs a fanout coordinator; `confirmed` is the previously persisted state (or null). A version persisted for another shard set
     * is dropped: a shard added since never acknowledged it, so rounds from it would skip what that shard's connections missed.
     */
    constructor(host: Host, confirmed: Confirmed | null);
    /** Returns whether all shards have confirmed through the current head cookie. */
    allAcked(): boolean;
    /**
     * Dispatches updates to all shards (each queuing independently) and awaits completion of currently scheduled rounds.
     * Returns whether every shard took its round: after false, the caller owes another deliver.
     */
    deliver(): Promise<boolean>;
}
export {};
//# sourceMappingURL=fanout.d.ts.map