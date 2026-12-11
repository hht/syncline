import type { Cursor } from '../sqlite/storage.ts';
import type { Used } from './commits.ts';
/**
 * Tracks and persists daily (UTC) written row counts for device pushes.
 *
 * Counts rowsWritten from each executed statement (the billed metric, including indexes),
 * counting even if the containing transaction subsequently rolls back (e.g. held writes).
 * Server writes and internal export schedule writes are not counted. Each commit records
 * cumulative rows up to that point directly on its commit record within the same transaction,
 * requiring no additional database writes for accounting.
 * When the object hibernates or restarts, it resumes from the latest recorded commit.
 * What it should not know: write limits or quota enforcement actions.
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 */
export declare class DailyWrites {
    #private;
    constructor(recorded: () => Used);
    /** Consumes all rows from a statement cursor and accumulates its written rows (rowsWritten is finalized after exhaustion). */
    count(cursor: Cursor): Record<string, unknown>[];
    /** Total SQL rows written by this object so far (used by pushes to bound per-batch workload). */
    get written(): number;
    /** Returns the number of rows written so far today (UTC). */
    today(): Used;
    /** Measures a single write: run executes it, and used supplies cumulative daily written rows for recording in the commit log. */
    measure<T>(run: (used: () => Used) => T): T;
}
//# sourceMappingURL=daily-writes.d.ts.map