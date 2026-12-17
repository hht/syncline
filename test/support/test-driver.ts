import type { Cursor } from '../../src/sqlite/storage.ts';

/**
 * Shared storage driver helpers across cloud test double and Rust device database:
 * savepoints for transactionSync, wrapping row tuples into Cursor, and caching prepared statements.
 * Agnostic to underlying storage implementation.
 */

/**
 * Executes body inside a savepoint for transactionSync: savepoints can nest unlike transactions; identically named savepoints shadow outer.
 * On error, rolls back to savepoint only if transaction remains active (SQLite auto-rollbacks on disk full / I/O errors).
 * @see https://sqlite.org/lang_savepoint.html
 */
export function savepoint<T>(exec: (sql: string) => void, inTransaction: () => boolean, body: () => T): T {
  exec('SAVEPOINT syncline');
  try {
    const result = body();
    exec('RELEASE syncline');
    return result;
  } catch (error) {
    if (inTransaction()) {
      exec('ROLLBACK TO syncline');
      exec('RELEASE syncline');
    }
    throw error;
  }
}

/**
 * Wraps a statement into a Cursor stepping as Durable Object SQL does: `step` returns the next row, or undefined at the end, and is called
 * for the first row as the cursor is made (where a statement's writes happen) and for each next row as the one before it is taken, so a
 * cursor read part way has stepped one row past the last row taken; `end` runs once, when a step finds the end or the cursor closes.
 * `columns` and `rowsWritten` are read after the first step. rowsRead counts the rows stepped, as Durable Object SQL counts the rows a
 * scan by primary key reads.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/api/sql.c%2B%2B#L407-L420 (steps one row ahead)
 */
export function cursor(step: () => unknown[] | undefined, columns: () => string[], written: () => number, end?: () => void) {
  let ahead = step();
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    end?.();
  };
  const names = columns();
  const rowsWritten = written();
  let rowsRead = 0;
  if (ahead === undefined) finish();
  else rowsRead += 1;
  const next = (): { done?: false; value: unknown[] } | { done: true; value?: never } => {
    const value = ahead;
    if (value === undefined) return { done: true };
    try {
      ahead = step();
    } catch (error) {
      ahead = undefined;
      finish();
      throw error;
    }
    if (ahead === undefined) finish();
    else rowsRead += 1;
    return { value };
  };
  const all = () => {
    const rows: unknown[][] = [];
    for (let row = next(); !row.done; row = next()) rows.push(row.value);
    return rows;
  };
  const made: Cursor & { readonly rowsRead: number; close(): void } = {
    rowsWritten,
    get rowsRead() {
      return rowsRead;
    },
    toArray: () => all().map((row) => Object.fromEntries(names.map((column, index) => [column, row[index]]))),
    raw: () => ({ toArray: all, next }),
    close: () => {
      ahead = undefined;
      finish();
    },
  };
  return made;
}

/** Wraps rows a driver returned at once into a Cursor (see {@link cursor}). */
export function cursorOver(columns: string[], rows: unknown[][], rowsWritten: number) {
  const remaining = rows.values();
  return cursor(
    () => remaining.next().value,
    () => columns,
    () => rowsWritten,
  );
}

/** Capacity for cached prepared statements: sufficient for statements across all tables in a single push or pull. */
const cachedStatements = 100;

/**
 * Retrieves prepared statement by SQL text with LRU reuse:
 * finalizes oldest statement when exceeding capacity; remaining statements finalized on database close.
 * @see https://docs.rs/rusqlite/latest/rusqlite/struct.Connection.html#method.prepare_cached
 */
export function statementCache<S>(prepare: (sql: string) => S, finalize: (statement: S) => void) {
  const statements = new Map<string, S>();
  return (sql: string) => {
    const statement = statements.get(sql) ?? prepare(sql);
    // Map preserves insertion order: delete and re-insert to position at end as most recently used.
    statements.delete(sql);
    statements.set(sql, statement);
    if (statements.size > cachedStatements) {
      const [oldest, evicted] = statements.entries().next().value as [string, S];
      statements.delete(oldest);
      finalize(evicted);
    }
    return statement;
  };
}
