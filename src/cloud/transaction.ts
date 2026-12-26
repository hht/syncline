import { and, eq, getTableColumns, type InferInsertModel, type InferSelectModel, is, SQL, sql } from 'drizzle-orm';
import { getTableConfig, type SQLiteAsyncDatabase, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Key, primaryKey } from '../tables/keys.ts';
import { affinityOf, ValidationError } from '../tables/validation.ts';

/**
 * Executes server writes (imports, payment webhooks, etc., without going through a device) on space tables.
 *
 * Reads use Drizzle's select. Writes are restricted to 4 operations by primary key, so touched rows are known directly from parameters.
 * What it should not know: what the caller does with touched rows.
 * @see https://zero.rocicorp.dev/docs/mutators
 */

export type Database = SQLiteAsyncDatabase<'sync', unknown>;

/** The `tx` a server write (`mutate`) receives: Drizzle's `select` for reads, and four writes by primary key. */
export type Transaction = {
  select: Database['select'];
  /** Does nothing if the primary key already exists. */
  insert<T extends SQLiteTable>(table: T, row: InferInsertModel<T>): void;
  /** Inserts the row if missing, or updates it with the provided values if present. */
  upsert<T extends SQLiteTable>(table: T, row: InferInsertModel<T>): void;
  /** Does nothing if the row does not exist; leaves undefined fields unchanged and sets null fields to null. */
  update<T extends SQLiteTable>(table: T, row: Partial<InferInsertModel<T>>): void;
  /** Does nothing if the row does not exist; throws ValidationError, as the writes do, for a key no row can hold. */
  delete<T extends SQLiteTable>(table: T, key: Partial<InferSelectModel<T>>): void;
};

/**
 * The `write` a server write (`mutate`) runs: synchronous, so TypeScript reports one returning a Promise (an async function),
 * whose writes after its first await would run after the transaction ends.
 */
export type ServerWrite<R> = (tx: Transaction) => R extends PromiseLike<unknown> ? never : R;

/**
 * Why a column value would not read back as written, or undefined. Drizzle maps a boolean column's value by truthiness ('false' is
 * true) and passes a number to a timestamp column as stored seconds. A JSON column takes any value JSON.stringify encodes, which it
 * encodes well-formed.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/columns/integer.ts
 */
function problem(column: SQLiteColumn, value: unknown) {
  if (column.columnType === 'SQLiteBoolean') return typeof value === 'boolean' ? undefined : 'must be a boolean';
  if (column.columnType === 'SQLiteTimestamp' && !(value instanceof Date)) return 'must be a Date';
  if (column.columnType === 'SQLiteTextJson') return encodes(value) ? undefined : 'must be a value JSON can encode';
  return boundProblem(column, column.mapToDriverValue(value));
}

/**
 * Why a value Drizzle binds to a column would not read back as written, or undefined. SQLite stores a lone surrogate as-is and reads it
 * back replaced, so the row would never match itself again, and stores NaN (which Drizzle makes of an invalid Date) as NULL. An SQL
 * expression, which a custom type may bind, is not inspected.
 */
function boundProblem(column: SQLiteColumn, bound: unknown) {
  if (is(bound, SQL)) return undefined;
  if (Number.isNaN(bound)) return 'number is NaN, which SQLite stores as NULL';
  if (typeof bound === 'string' && !bound.isWellFormed()) return 'text contains a lone surrogate';
  return storageProblem(affinityOf(column.getSQLType()), bound);
}

/**
 * Why a bound value does not fit a column stored as text, integer, or real, as its SQL type names it (custom types included), or
 * undefined; columns of other types, which only cloud-only tables hold, take any value. Durable Object SQL binds a number to a text
 * column as text such as '5.0', and any other value as its text, which a number column converts ('5' becomes 5); a STRICT integer column
 * refuses a number it cannot store exactly with SQLite's own error. Integer columns hold only safe integers, and real columns only
 * finite numbers, as the limits say.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/sql.h#L29 (a bound value is bytes, text, or a double)
 */
function storageProblem(storage: ReturnType<typeof affinityOf>, bound: unknown) {
  if (storage === undefined) return undefined;
  if (storage === 'text') return typeof bound === 'string' ? undefined : 'must be text';
  if (typeof bound !== 'number') return 'must be a number';
  if (storage === 'integer') return Number.isSafeInteger(bound) ? undefined : 'must be an integer';
  return Number.isFinite(bound) ? undefined : 'must be a finite number';
}

/** Whether JSON.stringify encodes a value: it throws for a bigint or a cycle, and returns undefined for a function or a Symbol. */
function encodes(value: unknown) {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

/** Throws ValidationError if a column value about to be stored would not read back as written; SQL expressions are not inspected. */
function wellFormed(table: SQLiteTable, row: Record<string, unknown>) {
  const issues = Object.entries(getTableColumns(table)).flatMap(([field, column]) => {
    const value = row[field];
    const message = value === undefined || value === null || is(value, SQL) ? undefined : problem(column, value);
    return message === undefined ? [] : [{ path: [field], message }];
  });
  if (issues.length > 0) throw new ValidationError(getTableConfig(table).name, issues);
}

/** Identifies row location: table name, caller-provided primary key (which names no row if expression is true), fields selecting the stored key, and Drizzle where condition. */
function locate(table: SQLiteTable, value: Record<string, unknown>) {
  const columns = primaryKey(table);
  const { name } = getTableConfig(table);
  for (const [field] of columns)
    if (value[field] === undefined || value[field] === null) throw new Error(`Write on table ${name} is missing primary key ${field}`);
  const key = Object.fromEntries(columns.map(([field, column]) => [column.name, column.mapToDriverValue(value[field])]));
  // Primary key values as stored in the database without Drizzle decoding (e.g. booleans as 0 or 1).
  const stored = Object.fromEntries(columns.map(([, column]) => [column.name, sql`${column}`]));
  // Whether a key value is an SQL expression, given as one or mapped to one: Drizzle binds a given expression as it is, though mapping it
  // through its column can turn it into a value, as a boolean column turns any object into 1.
  const expression = columns.some(([field, column]) => is(value[field], SQL) || is(key[column.name], SQL));
  return { name, key, stored, expression, where: and(...columns.map(([field, column]) => eq(column, value[field]))) };
}

/** Primary keys, as stored, of the existing rows a write locates. */
const existing = (db: Database, table: SQLiteTable, { stored, where }: ReturnType<typeof locate>): Key[] =>
  db.select(stored).from(table).where(where).all();

/** A write statement of one row, run as it is or with RETURNING. */
type Write = { run(): unknown; returning(fields: Record<string, SQL>): { all(): Record<string, unknown>[] } };

/**
 * Runs a write of one row and reports the row under the key the write gave if the statement wrote it, as a synced key compares byte for
 * byte and is stored as given: no key column takes $onUpdate, and a custom type maps a value the same way each call, as the limits
 * say. changes() counts only the rows the statement itself changed, as RETURNING would yield them, and
 * RETURNING on each row multiplied the CPU time of a large write on Cloudflare past the limit. A key holding an SQL expression is still
 * read by RETURNING, as the expression gives the key only once evaluated.
 * @see probes/cloudflare/returning.ts
 * @see https://sqlite.org/lang_corefunc.html#changes
 */
function write(db: Database, changed: (table: string, key: Key) => void, located: ReturnType<typeof locate>, statement: Write) {
  if (located.expression) {
    for (const row of statement.returning(located.stored).all()) changed(located.name, row);
    return;
  }
  statement.run();
  if (Number(db.get<{ n: number }>(sql`SELECT changes() AS n`)?.n) > 0) changed(located.name, located.key);
}

/**
 * Values an update sets: the primary key already matches the row, and setting it anyway rewrites every index of a WITHOUT ROWID table,
 * each billed as a row written. A row giving only its primary key still sets it, so the update touches the row as before.
 * @see https://sqlite.org/withoutrowid.html
 */
function changes(table: SQLiteTable, row: Record<string, unknown>) {
  const key = new Set(primaryKey(table).map(([field]) => field));
  const columns = getTableColumns(table);
  const rest = Object.fromEntries(
    Object.entries(row).filter(([field, value]) => !key.has(field) && Object.hasOwn(columns, field) && value !== undefined),
  );
  return Object.keys(rest).length > 0 ? rest : row;
}

/**
 * Values an upsert sets on conflict: the columns {@link changes} gives, each set to the value the insert proposed instead of binding it
 * again, as Durable Object SQL binds at most 100 parameters, which binding twice passes for a table of more than 50 columns.
 * @see https://sqlite.org/lang_upsert.html
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
function proposed(table: SQLiteTable, row: Record<string, unknown>) {
  const columns = getTableColumns(table);
  return Object.fromEntries(
    Object.entries(changes(table, row))
      .filter(([field, value]) => Object.hasOwn(columns, field) && value !== undefined)
      .map(([field]) => [field, sql`excluded.${sql.identifier((columns[field] as SQLiteColumn).name)}`]),
  );
}

/** Conflict clause of an upsert: on its primary key, set the columns {@link proposed} gives where {@link differs}. */
function conflict(table: SQLiteTable, row: Record<string, unknown>) {
  const setWhere = differs(table, row);
  return { target: primaryKey(table).map(([, column]) => column), set: proposed(table, row), ...(setWhere && { setWhere }) };
}

/**
 * Condition under which an upsert updates the row it conflicts with: a column given besides the key differs from the value the insert
 * proposed, so writing the values a row already holds changes nothing, commits nothing, and sends devices nothing ($onUpdateFn columns
 * left as they were). Compared byte for byte: a column's own collation could take `abc` and `ABC` as equal, losing the change; SQLite
 * still takes 1 and 1.0 as equal. Undefined when only the key is given, which touches the row ({@link changes}) so devices receive it again.
 * @see https://sqlite.org/lang_upsert.html
 * @see https://sqlite.org/datatype3.html#collating_sequences
 * @see https://sqlite.org/rowvalue.html
 * @see https://sqlite.org/limits.html#max_expr_depth
 */
function differs(table: SQLiteTable, row: Record<string, unknown>) {
  const key = new Set(primaryKey(table).map(([field]) => field));
  const columns = getTableColumns(table);
  const given = Object.entries(row).flatMap(([field, value]) =>
    !key.has(field) && Object.hasOwn(columns, field) && value !== undefined ? [sql.identifier((columns[field] as SQLiteColumn).name)] : [],
  );
  if (given.length === 0) return undefined;
  const name = sql.identifier(getTableConfig(table).name);
  // Row values: a chain of comparisons would pass SQLite's expression depth of 100 for a table of 50 columns
  const stored = sql.join(
    given.map((column) => sql`${name}.${column}`),
    sql`, `,
  );
  const proposed = sql.join(
    given.map((column) => sql`excluded.${column} COLLATE BINARY`),
    sql`, `,
  );
  return sql`(${stored}) IS NOT (${proposed})`;
}

/**
 * Returns tx with every method throwing once close is called: a call after the server write returned (an async write past its await)
 * would run outside its commit, unrecorded and unvalidated.
 */
function closable(tx: Transaction) {
  let closed = false;
  const guarded = Object.fromEntries(
    Object.entries(tx as unknown as Record<string, (...args: never[]) => unknown>).map(([name, method]) => [
      name,
      (...args: never[]) => {
        if (closed) throw new Error('Transaction is closed: tx was used after its server write returned');
        return method(...args);
      },
    ]),
  ) as Transaction;
  return {
    tx: guarded,
    close: () => {
      closed = true;
    },
  };
}

/**
 * Reports touched table names and primary keys to changed on insert and update (for the cloud to record modified rows).
 *
 * Reported keys are the given keys mapped to their stored values, or read from the rows when a key is an SQL expression, ensuring touched
 * rows are recorded identically to pushed device mutations.
 * Deletions are batched in pending until the next read/write, a delete whose key is an SQL expression, or until flush is called, then passed to deleting as an array per table
 * (for cascading deletes and commit recording).
 * When deleting handles the batch, it returns true; otherwise rows are deleted individually here.
 * After close is called, every tx method throws.
 */
export function transaction(
  db: Database,
  {
    changed,
    deleting,
    before,
  }: {
    changed: (table: string, key: Key) => void;
    deleting: (table: string, keys: Key[]) => boolean;
    /** Emits the existing stored primary key before an insert or update if the row already exists (used by shared spaces to record prior bucket membership). */
    before?: ((table: string, key: Key) => void) | undefined;
  },
): { tx: Transaction; flush: () => void; close: () => void } {
  /** Passes the stored primary key of an existing row to before. */
  const prior = (table: SQLiteTable, located: ReturnType<typeof locate>) => {
    if (!before) return;
    const [row] = existing(db, table, located);
    if (row) before(located.name, row);
  };
  /** Writes a row that may exist (upsert, update): records its prior state, then writes it with the statement `of` makes. */
  const rewrite = (table: SQLiteTable, row: Record<string, unknown>, of: (located: ReturnType<typeof locate>) => Write) => {
    flush();
    wellFormed(table, row);
    const located = locate(table, row);
    prior(table, located);
    write(db, changed, located, of(located));
  };
  /** Batched deletions mapping table to queued row key fields. */
  const pending = new Map<SQLiteTable, Record<string, unknown>[]>();
  const flush = () => {
    for (const [table, values] of pending) {
      const deleted = deleting(
        getTableConfig(table).name,
        values.flatMap((value) => {
          const located = locate(table, value);
          return located.expression ? existing(db, table, located) : [located.key];
        }),
      );
      if (!deleted) for (const value of values) db.delete(table).where(locate(table, value).where).run();
    }
    pending.clear();
  };
  // Implementation works with untyped tables because Drizzle types cannot expand over generic tables; external type remains Transaction.
  // Only rows that were actually written are reported to changed: inserting an existing row or updating a nonexistent row touches nothing.
  const tx = {
    select: (...fields: Parameters<Database['select']>) => {
      flush();
      return db.select(...fields);
    },
    insert: (table: SQLiteTable, row: Record<string, unknown>) => {
      flush();
      wellFormed(table, row);
      const located = locate(table, row);
      write(db, changed, located, db.insert(table).values(row).onConflictDoNothing());
    },
    upsert: (table: SQLiteTable, row: Record<string, unknown>) =>
      rewrite(table, row, () => db.insert(table).values(row).onConflictDoUpdate(conflict(table, row))),
    update: (table: SQLiteTable, row: Record<string, unknown>) =>
      rewrite(table, row, ({ where }) => db.update(table).set(changes(table, row)).where(where)),
    delete: (table: SQLiteTable, key: Record<string, unknown>) => {
      // Enforces complete primary keys immediately on call (locate throws if incomplete), refuses a key no row can hold as writes do rather than deleting nothing, and copies the key fields so later mutations of the caller object do not affect queued deletions.
      const { expression } = locate(table, key);
      const fields = Object.fromEntries(primaryKey(table).map(([field]) => [field, key[field]]));
      wellFormed(table, fields);
      // An expression can read rows, so the deletions before this one run first, as they do before every other write.
      if (expression) flush();
      if (!pending.has(table)) pending.set(table, []);
      pending.get(table)?.push(fields);
    },
  } as Transaction;
  return { ...closable(tx), flush };
}
