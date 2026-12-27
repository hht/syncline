import type { Cookie, Op } from '../protocol/messages.ts';
import { type TableReads } from './batches.ts';
import type { Buckets, Subscription } from './buckets.ts';
import type { Commits } from './commits.ts';
import type { scopeOf } from './evolution.ts';
import type { Position } from './position.ts';
/** Execution budget: row read count ceiling (including skipped rows) and op character limit (JSON, opChars). */
export type Budget = {
    rows: number;
    chars: number;
};
/** Visibility context for shared spaces: `buckets` defines bucket rules, `subscription` lists subscribed buckets, and `added` lists newly added buckets beyond the landed subscription. Omitted for private spaces (all rows visible). */
export type Visible = {
    buckets: Buckets;
    subscription: Subscription;
    added: ReadonlySet<string>;
};
/** Storage access required for reading: table reads, commit log batch queries, and scope table evolution. */
type Store = {
    tables: TableReads;
    commits: Pick<Commits, 'after'>;
    entered: ReturnType<typeof scopeOf>;
};
/** Single reader execution step: scans from position, walks tail to head (latest version at step invocation; synchronous call prevents intervening commits), opens subsequent rounds, and halts when budget is spent. */
export declare class Step {
    #private;
    /** Total op characters emitted in this chunk, and row scan count (for download progress: counting multiple memberships separately). */
    chars: number;
    scanned: number;
    position: Position;
    /** Constructs a read step; `store` provides storage access, `position` is start position, `head` is latest version, `ops` contains prior ops (e.g. full pull clear), and `visible` provides shared space visibility rules. */
    constructor(store: Store, { position, head, budget, ops, visible }: {
        position: Position;
        head: Cookie;
        budget: Budget;
        ops: Op[];
        visible: Visible | undefined;
    });
    /** Runs the step; returns true if caught up to head, false if paused on exhausted budget or at the start of the next round. */
    run(): boolean;
}
export {};
//# sourceMappingURL=read-step.d.ts.map