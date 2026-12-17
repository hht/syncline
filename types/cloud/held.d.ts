import type { Poke } from '../protocol/messages.ts';
import { type Query, type Scan } from '../sqlite/storage.ts';
/**
 * Persists held writes for inspection and resubmission.
 *
 * When a pushed client mutation fails execution (validation, limits, constraints, etc.), the client's lmid
 * is still advanced to prevent blocking subsequent writes from that client. The raw mutation payload and failure reason
 * are stored in _syncline_held so they can be inspected, repaired, and resubmitted without losing data.
 * Changes are split across rows by valueChars code units so each row remains within single-value storage limits,
 * without splitting surrogate pairs.
 * Operations execute within caller-provided transactions.
 * What it should not know: how mutations execute.
 * @see https://doc.replicache.dev/reference/server-push
 */
/** Held write summary: client ID, mutation ID, and failure reason (as surfaced in pokes and final chunks). */
export type Held = NonNullable<Poke['held']>[number];
/** Held write as listed for the integrator: its summary, the commit version recording the hold, when it was held, and its raw changes. */
type Listed = Held & {
    version: number;
    at: number;
    changes: unknown;
};
/** Formats held writes for pokes and final chunks (omitted when empty). */
export declare const heldIn: (held: Held[]) => {
    held: {
        client: string;
        id: number;
        reason: string;
    }[];
} | {
    held?: never;
};
export declare class HeldWrites {
    #private;
    constructor(query: Query, scan: Scan);
    /** Records a held write: version is the commit version recording the hold; changes is the raw pushed payload. */
    add(version: number, { client, id, reason }: Held, changes: unknown): void;
    /** Returns held writes after version (push pokes include writes held in the current batch; catch-up pokes include writes held after cookie). */
    since(version: number): Held[];
    /**
     * Returns held writes for specified clients starting from their earliest pending mutation ID (included in final chunks).
     * Queries by primary key (client, mutation_id) to bound scan size.
     */
    from(earliest: Record<string, number>): Held[];
    /**
     * Lists held writes including raw changes and timestamps in chronological order.
     * Paginated by limit items and ~readBytes total payload bytes: takes a write while the writes before it total less than readBytes, and
     * always the first; after specifies the commit version of the last item on the previous page.
     */
    list({ limit, after }?: {
        limit?: number;
        after?: number;
    }): Listed[];
    has(client: string, id: number): boolean;
    /** Retrieves the raw changes of a held write without deleting it. */
    changes(client: string, id: number): unknown;
    remove(client: string, id: number): void;
}
export {};
//# sourceMappingURL=held.d.ts.map