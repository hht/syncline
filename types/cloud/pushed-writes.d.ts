import type { Cookie } from '../protocol/messages.ts';
import type { Pushed } from '../protocol/parse.ts';
import { type Declaration } from '../tables/declaration.ts';
import { type CommitContext } from './commit-write.ts';
import type { DailyWrites } from './daily-writes.ts';
import type { Events } from './events.ts';
import type { HeldWrites } from './held.ts';
import type { WrittenRows } from './written-rows.ts';
/**
 * Executes pushed client writes: a run of consecutive writes as one commit, or one write alone, holding a write that cannot execute
 * (malformed, read-only table, rejected rows, failing validation or foreign keys) with its reason while advancing lmid.
 * What it must not know: which writes are due (lmids, gaps), the push budget, or pokes.
 */
/** What executing pushed writes reads and writes: commit context, daily accounting, held writes, events, and the declared schema. */
type Dependencies = {
    context: CommitContext;
    daily: DailyWrites;
    held: HeldWrites;
    events: Events;
    declaration: Declaration;
    retired: ReadonlySet<string>;
    readOnly: ReadonlySet<string>;
};
export declare class PushedWrites {
    #private;
    constructor(deps: Dependencies);
    /**
     * Executes mutations[at], which is due, as the start of a run changing at most room rows (Process in TLA+ models), or alone if no run
     * forms or the run fails for a reason other than storage (rolled back, so its writes then execute one at a time, holding as alone).
     * Transient storage errors propagate. Returns the head and how many writes it decided.
     */
    execute(mutations: Pushed[], at: number, room: number, written: WrittenRows): {
        head: Cookie;
        decided: number;
    };
}
export {};
//# sourceMappingURL=pushed-writes.d.ts.map