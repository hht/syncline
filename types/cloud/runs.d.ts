import type { Change, Value } from '../protocol/messages.ts';
import type { Pushed } from '../protocol/parse.ts';
/**
 * Finds runs: consecutive pushed writes of one client with contiguous IDs that commit as one write, leaving the same rows as executing
 * them one by one. Each row merges its columns in order, later values winning, and becomes a put if any write put it. A put that leaves
 * out a column patched before the row's first put would end differently depending on whether the row exists (patches skip missing
 * rows), so such a write cannot join. Rows are told apart by their JSON keys, each naming one SQLite row, as a key value of another type
 * than its column (text "1" for an INTEGER 1) is refused.
 * Laws, proven for the Lean definition `Runs.run`: a run leaves the rows its writes would one by one if none of them were refused, writes
 * every row that ends other than it was, and its IDs follow each other from the first.
 * What it must not know: storage, lmids, holds, or which changes the cloud accepts.
 * @see Process in model/Private.tla
 */
/** A put or patch change with the primary key of its row. */
type Keyed = {
    change: Exclude<Change, {
        op: 'del';
    }>;
    key: Record<string, Value>;
};
/** A write that can join a run: its changes with row keys, and the retired names dropped from them. */
export type Joinable = {
    keyed: Keyed[];
    dropped: string[] | undefined;
};
/**
 * Run starting at mutations[at], changing at most room rows: its last ID, length, merged changes, and the retired names dropped from
 * each write; undefined if fewer than two writes join. joinable gives a write's changes, or undefined if it cannot join.
 */
export declare function runAt(mutations: Pushed[], at: number, room: number, joinable: (mutation: Pushed) => Joinable | undefined): {
    last: number;
    length: number;
    changes: Change[];
    dropped: {
        id: number;
        names: string[];
    }[];
} | undefined;
export {};
//# sourceMappingURL=runs.d.ts.map