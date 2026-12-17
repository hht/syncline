/**
 * Synchronous SQLite storage interface required by the cloud.
 * Matches the subset of Durable Object `ctx.storage` needed by Syncline and Drizzle's durable-sqlite driver.
 * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 */
export type Storage = {
  sql: { exec(query: string, ...bindings: unknown[]): Cursor };
  /** Executes a synchronous transaction callback, rolling back if an exception is thrown. */
  transactionSync<T>(body: () => T): T;
};

/**
 * Cloud storage interface including database size in bytes for download progress estimation.
 * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 */
export type CloudStorage = Storage & { sql: { readonly databaseSize: number } };

/**
 * Maximum byte length of one value or row Syncline stores or binds (a parameter, a commit log entry, a part of a held write): a design
 * constant, equal to D1's row limit, while Durable Object SQL takes up to 8 MiB. Devices hold the same number; synced rows are held to
 * `rowBytes`, below it.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.h#L78 (`MAX_ROW_LENGTH`, 8 MiB and 34 bytes)
 * @see https://developers.cloudflare.com/d1/platform/limits/
 */
export const valueBytes = 2_000_000;

/**
 * Maximum UTF-8 bytes of one SQL statement Durable Object SQL runs.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.c%2B%2B#L1485
 */
export const statementBytes = 100_000;

/** Maximum chunk size in UTF-16 code units when slicing values, leaving headroom below valueBytes. */
export const valueChars = valueBytes / 4;

/**
 * Permanent write rejection error.
 * Signals that a mutation failed validation, foreign-key constraints, or schema checks,
 * distinguishing application write rejections from transient database failures.
 */
export class Reject extends Error {
  /** Wraps a value integrator code threw, kept as the cause; reading its text never throws, though the value can make that fail too. */
  static of(thrown: unknown) {
    let message: string;
    try {
      message = String(thrown instanceof Error ? thrown.message : thrown);
    } catch {
      message = 'Integrator code threw a value that cannot be read as text';
    }
    return new Reject(message, { cause: thrown });
  }
}

/**
 * Checks whether a database error is transient and safe to retry.
 * Matches SQLite transient codes (BUSY, LOCKED, NOMEM, INTERRUPT, IOERR, FULL) and platform retryable flags.
 * Permanent errors (constraint violations, schema mismatches, type errors) are not transient.
 * @see https://sqlite.org/rescode.html
 * @see https://github.com/cloudflare/workerd/blob/v1.20260930.2/src/workerd/util/sqlite.c%2B%2B
 * @see https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
 */
export function isTransient(error: unknown) {
  // Reject errors may include user-provided column names or validation values; they are never storage errors.
  if (!(error instanceof Error) || error instanceof Reject) return false;
  return (error as { retryable?: unknown }).retryable === true || /\bSQLITE_(BUSY|LOCKED|NOMEM|INTERRUPT|IOERR|FULL)/.test(error.message);
}

export type Cursor = {
  /** Array of row objects keyed by SQL column names. */
  toArray(): Record<string, unknown>[];
  /** Column-ordered row arrays with an iterator stepping the statement one row at a time. */
  raw(): { toArray(): unknown[][]; next(): { done?: false; value: unknown[] } | { done: true; value?: never } };
  /**
   * Ends the statement before its last row, so the next statement running the same SQL reuses it rather than compiling another.
   * Workers runtimes before v1.20261124.1 (Wrangler before 4.169.0) lack it; there the statement ends once the cursor is collected.
   * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/api/sql.c%2B%2B#L78-L88 (a statement in use compiles anew)
   */
  close?(): void;
  /**
   * Number of rows written by the statement, including index rows.
   * Provided by Durable Object storage cursors for billing calculations.
   * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#exec
   */
  rowsWritten: number;
};

/** Executes a SQL statement in the active transaction and returns all result rows. */
export type Query = (sql: string, ...bindings: unknown[]) => Record<string, unknown>[];

/**
 * Steps a SELECT row by row, taking each row as an array of its columns in SELECT order, and steps on after a row only while `more`,
 * called with each row taken, returns true. `read` counts the rows the statement stepped: those taken, and one more once `more` stops
 * it, as Durable Object SQL steps one row past each row it returns, loading its columns (or finds the end there). The statement ends
 * within the call, so no cursor stays open across a caller's `yield`.
 * Laws: `rows` is the statement's rows up to and including the first one `more` refuses, or all of them; `more` sees each taken row
 * once, in order; `read` is `rows.length`, plus 1 when `more` refused one.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/api/sql.c%2B%2B#L407-L420 (steps one row ahead)
 */
export type Scan = (sql: string, bindings: readonly unknown[], more: (row: unknown[]) => boolean) => { rows: unknown[][]; read: number };

/** Creates a Scan over a Storage instance; a SELECT writes no row, so its cursor's rowsWritten is not read. */
export const scanOf =
  (storage: Storage): Scan =>
  (sql, bindings, more) => {
    const cursor = storage.sql.exec(sql, ...bindings);
    const steps = cursor.raw();
    const rows: unknown[][] = [];
    try {
      for (let step = steps.next(); !step.done; step = steps.next()) {
        rows.push(step.value);
        if (!more(step.value)) return { rows, read: rows.length + 1 };
      }
      return { rows, read: rows.length };
    } finally {
      cursor.close?.();
    }
  };

/** Creates a Query helper wrapping a Storage instance. */
export const queryOf =
  (storage: Storage): Query =>
  (sql, ...bindings) =>
    storage.sql.exec(sql, ...bindings).toArray();
