import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
/**
 * Turns foreign key enforcement off for the whole object, which SQLite allows only as one, if storage holds a foreign key the schema
 * declares, or one naming a retired table or column; `retired` is the option as given, `keep` the cloud-only tables. Called as the
 * object starts, before it writes: SQLite ignores the pragma within a transaction, and the runtime opens one at the first write until the
 * next turn of the event loop. A subclass that wrote before calling super holds one open, so requests then wait for its commit.
 * @see https://sqlite.org/pragma.html#pragma_foreign_keys
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/util/sqlite.c%2B%2B#L589 (allowed)
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L355 (the transaction)
 */
export declare function ignoreNativeReferences(ctx: DurableObjectState, tables: SQLiteTable[], keep: SQLiteTable[], retired?: unknown): void;
//# sourceMappingURL=native-references.d.ts.map