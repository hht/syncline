import type { BindableValue, Database, PreparedStatement, Sqlite3Static, SqlValue } from '@sqlite.org/sqlite-wasm';
import type { Storage } from '../../src/sqlite/storage.ts';
import { cursor, savepoint, statementCache } from './test-driver.ts';

/** A value as Durable Object SQL binds it, numbers left to bindDouble; a bigint and a Symbol throw as there. */
function asBound(value: unknown): BindableValue {
  if (value === undefined || value === null || typeof value === 'number') return null;
  if (typeof value === 'string') return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'bigint') throw new TypeError('Cannot convert a BigInt value to a number');
  // A template literal throws for a Symbol, which String() would turn into text.
  return `${value as string}`;
}

/**
 * Executes a prepared statement, stepping its rows as the cursor is read (see {@link cursor}) and resetting the statement and clearing
 * bindings once a step finds the end or the cursor closes, then running `end`.
 * Binds values as Durable Object SQL does: every number as a double, where oo1 would bind integral
 * numbers as int64, corrupting those beyond it; bytes as a blob; undefined as null; and any other value as its text.
 * Column names are retrieved after the first step to reflect dynamic re-compilation after schema alterations (e.g. added columns).
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/sql.h#L29 (a bound value is bytes, text, or a double)
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/util/sqlite.c%2B%2B#L1714 (bindings must match the parameters)
 * @see https://sqlite.org/c3ref/prepare.html (sqlite3_prepare_v2 re-compilation)
 */
function run(
  bindDouble: (statement: PreparedStatement, index: number, value: number) => void,
  rowOf: (statement: PreparedStatement) => SqlValue[],
  changes: () => number,
  statement: PreparedStatement,
  bindings: unknown[],
  end: () => void,
) {
  const before = changes();
  const finish = () => {
    statement.reset(true);
    end();
  };
  try {
    if (bindings.length !== statement.parameterCount) throw new Error('Wrong number of parameter bindings for SQL query.');
    if (bindings.length > 0) {
      statement.bind(bindings.map(asBound));
      for (const [index, value] of bindings.entries()) if (typeof value === 'number') bindDouble(statement, index + 1, value);
    }
    return cursor(
      () => (statement.step() ? rowOf(statement) : undefined),
      // Statements without result columns (DDL, DML) throw when fetching column names.
      () => (statement.columnCount > 0 ? statement.getColumnNames() : []),
      () => changes() - before,
      finish,
    );
  } catch (error) {
    finish();
    throw error;
  }
}

/**
 * Wraps official SQLite WASM database as a Storage test double for Durable Object ctx.storage in tests.
 * @see https://sqlite.org/wasm/doc/trunk/api-oo1.md
 */
export function sqliteWasmStorage(sqlite3: Sqlite3Static, db: Database) {
  const { capi } = sqlite3;
  const check = (code: number) => {
    if (code !== capi.SQLITE_OK) throw new Error(`SQLite returned ${capi.sqlite3_js_rc_str(code)}`);
  };
  const inTransaction = () => capi.sqlite3_get_autocommit(db) === 0;
  // oo1 decodes text with a default TextDecoder, which drops a leading U+FEFF; Durable Object SQL returns it.
  const text = new TextDecoder('utf-8', { ignoreBOM: true });
  const rowOf = (statement: PreparedStatement) =>
    Array.from({ length: statement.columnCount }, (_, index) => {
      const pointer = statement.pointer as number;
      if (capi.sqlite3_column_type(pointer, index) !== capi.SQLITE_TEXT) return statement.get(index);
      const start = capi.sqlite3_column_blob(pointer, index);
      return text.decode(sqlite3.wasm.heap8u().slice(start, start + capi.sqlite3_column_bytes(pointer, index)));
    });
  // Statements a cursor still steps, and those among them the cache evicted meanwhile, finalized once their cursor ends.
  const open = new Set<PreparedStatement>();
  const evicted = new Set<PreparedStatement>();
  const prepared = statementCache(
    (query) => db.prepare(query),
    (statement) => (open.has(statement) ? evicted.add(statement) : statement.finalize()),
  );
  return {
    sql: {
      exec: (query: string, ...bindings: unknown[]) => {
        const cached = prepared(query);
        // A statement a cursor still steps runs again as a one-off statement, as in Durable Object SQL.
        // @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/api/sql.c%2B%2B#L78-L88
        const statement = open.has(cached) ? db.prepare(query) : cached;
        open.add(statement);
        return run(
          (statement, index, value) => check(capi.sqlite3_bind_double(statement.pointer as number, index, value)),
          rowOf,
          () => capi.sqlite3_total_changes(db),
          statement,
          bindings,
          () => {
            open.delete(statement);
            if (statement !== cached || evicted.delete(statement)) statement.finalize();
          },
        );
      },
    },
    transactionSync: <T>(body: () => T) => savepoint((sql) => db.exec(sql), inTransaction, body),
  } satisfies Storage;
}
