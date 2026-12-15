import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Change, Value } from '../protocol/messages.ts';
import { type Query } from '../sqlite/storage.ts';
/**
 * Applies local and remote row changes to the SQLite database.
 * Shared execution engine for cloud push intake and device rebase replay.
 * Applies column-level overwrites: put upserts the full row; patch updates, if the row exists, the specified columns whose values
 * differ from it, writing nothing when none does; del deletes by primary key.
 * Cascade deletes follow Drizzle foreign keys (matching SQLite ON DELETE CASCADE).
 * Foreign key violations reject mutations to prevent orphan rows.
 * @see https://docs.powersync.com/client-sdks/writing-data
 * @see https://sqlite.org/foreignkeys.html#fk_actions
 */
type Room = {
    rows: number;
    bytes: number;
    failed?: {
        error: unknown;
    };
};
/**
 * Row change notification callback receiving table, primary key, and optional bucket or metadata names.
 * Carries room budget tracking remaining rows and bytes, and the first reporting or cascading failure (see {@link checkReported}).
 */
export type Changed = ((table: string, key: Record<string, Value>, before?: string[]) => void) & {
    readonly room: Room;
    readonly maxRows: number;
};
/** Readback specification for returning extra columns during deletes and mapping them to before-metadata. */
export type Readback = {
    columns: (table: string) => string;
    before: (row: Record<string, Value>) => string[];
};
/**
 * Wraps a changed callback with budget enforcement, tracking remaining row and byte quotas.
 * Throws Reject when row counts exceed writeRows or primary keys exceed writeKeyBytes, and records the first error thrown.
 */
export declare function limitRows(rows: number, changed: (table: string, key: Record<string, Value>, before?: string[]) => void): Changed;
/**
 * Throws the first error thrown while reporting or cascading a row, after the write: rows are stored before they are reported, and a
 * cascading delete can fail after deleting its parent rows, so a write that caught that error and went on would commit rows missing
 * from the commit log, or orphaned child rows.
 */
export declare function checkReported({ room }: Changed): void;
export declare class Rows {
    #private;
    /** Initializes row handler with table definitions. */
    constructor(tables: SQLiteTable[]);
    /** Checks whether a table name is tracked in synced tables. */
    has(table: string): boolean;
    /**
     * Writes changes inside the caller's transaction, reporting modified rows to changed.
     * Applies upserts before deletes to prevent premature cascade deletion of moved child rows, so it refuses changes naming a row more
     * than once, which would end depending on that order; devices send one change per row.
     */
    write(query: Query, changes: Change[], changed: Changed): void;
    /** Primary key of a put or patch row, or undefined if write would reject the row before running it. */
    keyIn(table: string, row: Record<string, Value>): Record<string, Value> | undefined;
    /**
     * Deletes rows by primary key and recursively cascades to referencing child rows.
     * Counts pending rows and bytes before deleting to reject oversized operations before allocating memory.
     */
    delete(query: Query, table: string, keys: Record<string, Value>[], changed: Changed, readback?: Readback): void;
    /** Verifies foreign key references for an updated row after writes commit. */
    check(query: Query, table: string, key: Record<string, Value>): void;
    /** Verifies that referencing columns in a row target existing parent rows. */
    checkParents(query: Query, table: string, row: Record<string, unknown>): void;
}
export {};
//# sourceMappingURL=rows.d.ts.map