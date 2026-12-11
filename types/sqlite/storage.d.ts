/**
 * Synchronous SQLite storage interface required by the cloud.
 * Matches the subset of Durable Object `ctx.storage` needed by Syncline and Drizzle's durable-sqlite driver.
 * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 */
export type Storage = {
    sql: {
        exec(query: string, ...bindings: unknown[]): Cursor;
    };
    /** Executes a synchronous transaction callback, rolling back if an exception is thrown. */
    transactionSync<T>(body: () => T): T;
};
/**
 * Cloud storage interface including database size in bytes for download progress estimation.
 * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 */
export type CloudStorage = Storage & {
    sql: {
        readonly databaseSize: number;
    };
};
/**
 * Maximum byte length of a single string, BLOB, or table row in Durable Object SQL storage.
 * Values stored by Syncline (a row, parameter, or commit log entry) derive from this ceiling; devices hold the same number and reject a
 * local write whose synced columns approach it, before upload rather than being held on the server.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const valueBytes = 2000000;
/**
 * Maximum UTF-8 bytes of one SQL statement Durable Object SQL runs.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.c%2B%2B#L1485
 */
export declare const statementBytes = 100000;
/** Maximum chunk size in UTF-16 code units when slicing values, leaving headroom below valueBytes. */
export declare const valueChars: number;
/**
 * Permanent write rejection error.
 * Signals that a mutation failed validation, foreign-key constraints, or schema checks,
 * distinguishing application write rejections from transient database failures.
 */
export declare class Reject extends Error {
    /** Wraps a value integrator code threw, kept as the cause; reading its text never throws, though the value can make that fail too. */
    static of(thrown: unknown): Reject;
}
/**
 * Checks whether a database error is transient and safe to retry.
 * Matches SQLite transient codes (BUSY, LOCKED, NOMEM, INTERRUPT, IOERR, FULL) and platform retryable flags.
 * Permanent errors (constraint violations, schema mismatches, type errors) are not transient.
 * @see https://sqlite.org/rescode.html
 * @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/util/sqlite.c%2B%2B
 * @see https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
 */
export declare function isTransient(error: unknown): boolean;
export type Cursor = {
    /** Array of row objects keyed by SQL column names. */
    toArray(): Record<string, unknown>[];
    /** Column-ordered row arrays with an iterator for single-row reads. */
    raw(): {
        toArray(): unknown[][];
        next(): {
            done?: false;
            value: unknown[];
        } | {
            done: true;
            value?: never;
        };
    };
    /**
     * Number of rows written by the statement, including index rows.
     * Provided by Durable Object storage cursors for billing calculations.
     * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#exec
     */
    rowsWritten: number;
};
/** Executes a SQL statement in the active transaction and returns all result rows. */
export type Query = (sql: string, ...bindings: unknown[]) => Record<string, unknown>[];
/** Creates a Query helper wrapping a Storage instance. */
export declare const queryOf: (storage: Storage) => Query;
//# sourceMappingURL=storage.d.ts.map