import { type InferInsertModel, type InferSelectModel } from 'drizzle-orm';
import { type SQLiteAsyncDatabase, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Key } from '../tables/keys.ts';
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
 * Reports touched table names and primary keys to changed on insert and update (for the cloud to record modified rows).
 *
 * Reported keys are the given keys mapped to their stored values, or read from the rows when a key is an SQL expression, ensuring touched
 * rows are recorded identically to pushed device mutations.
 * Deletions are batched in pending until the next read/write, a delete whose key is an SQL expression, or until flush is called, then passed to deleting as an array per table
 * (for cascading deletes and commit recording).
 * When deleting handles the batch, it returns true; otherwise rows are deleted individually here.
 * After close is called, every tx method throws.
 */
export declare function transaction(db: Database, { changed, deleting, before, }: {
    changed: (table: string, key: Key) => void;
    deleting: (table: string, keys: Key[]) => boolean;
    /** Emits the existing stored primary key before an insert or update if the row already exists (used by shared spaces to record prior bucket membership). */
    before?: ((table: string, key: Key) => void) | undefined;
}): {
    tx: Transaction;
    flush: () => void;
    close: () => void;
};
//# sourceMappingURL=transaction.d.ts.map