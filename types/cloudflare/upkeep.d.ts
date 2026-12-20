import type { Events } from '../cloud/events.ts';
import type { Query } from '../sqlite/storage.ts';
import { type Chore, type Schedule } from './schedule.ts';
/** Commit log truncation operations: checks byte cap and executes one truncation step (returns true if more commits remain). */
type Truncation = {
    commitsOverLimit(): boolean;
    truncate(): boolean;
};
/** Bucket row counting operations: checks if work is pending and steps counting (returns true if more work remains). */
type Counting = {
    pending(): boolean;
    step(): boolean;
};
export declare class Upkeep {
    #private;
    /**
     * Initializes maintenance tasks: indexes contains DDL statements for missing or stale indexes; keep protects cloud-only tables;
     * truncation trims commits; counting tallies bucket rows. Schedules pending tasks on construction.
     */
    constructor(query: Query, indexes: string[], keep: string[], timetable: Schedule, events: Events, { truncation, counting }: {
        truncation: Truncation;
        counting?: Counting | undefined;
    });
    /** Checks commit log byte limits after a commit and schedules truncation if needed. */
    written(): void;
    /** Matches a registered task name in the schedule table and returns the corresponding Chore, or undefined. */
    chore(registered: string): Chore | undefined;
}
export {};
//# sourceMappingURL=upkeep.d.ts.map