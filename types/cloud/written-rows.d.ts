import type { Op } from '../protocol/messages.ts';
/** Emits the post-write value of a touched row (undefined if deleted). */
export type Touched = (table: string, key: Record<string, unknown>, row: Record<string, unknown> | undefined) => void;
export declare class WrittenRows {
    #private;
    /** Initializes with a maximum poke byte budget; 0 disables poke recording (e.g. when no devices are online). */
    constructor(limit: number);
    /**
     * Records rows modified in a single commit: commit runs in a transaction and reports the post-write value of each row.
     * If commit throws, nothing is recorded and the error propagates.
     * Measures size incrementally: if the addition exceeds limit, buffered rows are dropped to avoid holding large writes in memory.
     */
    record<T>(commit: (touched: Touched) => T): T;
    /** Returns the array of operations for the poke, or undefined if the byte limit was exceeded or pokes are disabled. */
    ops(): Op[] | undefined;
}
//# sourceMappingURL=written-rows.d.ts.map