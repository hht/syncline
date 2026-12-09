import type { CloudStorage, Query } from '../sqlite/storage.ts';
import { type Buckets, type Subscription } from './buckets.ts';
/** Tracks row increments and decrements across buckets during a write (BucketRows tally): `add` reports row bucket memberships before and after, and `flush` commits counts within the write transaction. */
export type Tally = {
    add: (table: string, key: Record<string, unknown>, before: readonly string[], now: readonly string[]) => void;
    flush: () => void;
};
export declare class BucketRows {
    #private;
    /** Constructs a bucket row counter; `storage` is the shared space storage (background steps execute in its transactions), and `tables` lists synced tables with primary key columns. */
    constructor(storage: CloudStorage, query: Query, buckets: Buckets, tables: {
        table: string;
        key: string[];
    }[]);
    /** Advances tables to a new generation and restarts counting from scratch (when opened with new or modified rules, or when entering sync); tables without bucket rules finish immediately. */
    restart(tables: string[]): void;
    /** Collects bucket row increments/decrements for a write: counts each row once (before is pre-write buckets, now is post-write), and updates only already counted rows. */
    tally(): Tally;
    /**
     * Sums row counts across all buckets in the subscription (counting a row multiple times if in multiple buckets, matching full-pull scans); returns undefined if any covered table has not finished counting.
     * `read` reports the number of index lookups performed (one per table per bucket).
     */
    total(subscription: Subscription): {
        total: undefined;
        read: number;
    } | {
        total: number;
        read: number;
    };
    /** Performs one background step (a single transaction reading at most `rows` rows): counts rows for the next incomplete table in the order `tables` lists them, or purges stale counts if all are counted; returns whether work remains. */
    step(rows?: number): boolean;
    /** Returns whether uncounted tables or stale counts remain. */
    pending(): boolean;
}
//# sourceMappingURL=bucket-rows.d.ts.map