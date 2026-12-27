import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Cookie } from '../protocol/messages.ts';
import type { Query, Storage } from '../sqlite/storage.ts';
import type { Buckets } from './buckets.ts';
import type { Keys } from './commits.ts';
import type { Events } from './events.ts';
/**
 * Tracks schema evolution across cloud deployments.
 *
 * Persists synced tables and columns (_syncline_synced), the latest commit version at which each table entered sync (_syncline_scope, used by pull scans),
 * and retired names with deletion timestamps (_syncline_retired), comparing them against the current declaration on open.
 * Scope changes are recorded in the commit log alongside data mutations (Enter, Leave in the TLA+ models):
 * entered tables or columns (including those that left and returned) record their version in the scope table and produce a keyless commit;
 * pulls then place the table into the scan set, dropping existing rows on the device and streaming current primary-key rows.
 * Adding a column also rescans the whole table: older app versions store new columns in _extra for checksum verification, which requires complete rows.
 * Workload on space open does not scale with row count.
 * Left items record drops; devices clear them and stop tracking them. Retired names can never return to sync; re-declaring them throws an error.
 * Retired tables are physically dropped by upkeep chores after a grace period; retired columns remain unused (SQLite column drops require table rewrites).
 * Undeclared items without retired entries (e.g. code rollbacks) are treated as temporarily excluded and rescan in full if re-added.
 * Scope evolution on open runs within an internal transaction in evolveOnOpen, committing alongside drops and rescan entries.
 * Shared space bucket rule revisions (reviseRules) run in a caller-managed transaction, and table drops run as standalone DROP statements.
 * What it should not know: commit logging mechanics or pull chunk streaming.
 * @see https://zero.rocicorp.dev/docs/schema
 * @see https://protobuf.dev/programming-guides/proto3/#reserved
 */
/**
 * Returns pull scope information from the scope table.
 *
 * since returns the commit version at which each table most recently entered sync (or had columns or bucket rules revised), defaulting to 0.
 * scanSet returns tables entering between from (exclusive, or -1 for full pulls) and to (inclusive), in the order of tables.
 */
export declare function scopeOf(query: Query, tables: string[]): {
    since: (table: string) => number;
    scanSet: (from: Cookie | null, to: Cookie) => string[];
};
/** Grace period before permanently dropping a retired synced table, allowing recovery if retired in error. */
export declare const retiredGrace: number;
/** Schema changes detected during space open: entered tables/columns and left tables/columns. */
type SchemaChange = {
    entered: string[];
    left: string[];
};
/**
 * Updates schema records to match the current declaration on open.
 *
 * tables contains synced tables, declared contains retired names, fresh indicates a newly created space with no prior commits,
 * and record persists a key-only commit returning the resulting version.
 * Returns the combined set of retired names and the detected schema changes.
 */
export declare function evolve(query: Query, tables: SQLiteTable[], declared: string[], fresh: boolean, record: (keys: Keys) => number, now?: number): {
    retired: Set<string>;
    change: SchemaChange;
};
/**
 * Evolves schema records within a transaction when opening a space.
 *
 * Updates records to match the current declaration, records rescan versions for entered tables,
 * and emits schema.changed if the sync scope modified.
 * Returns the schema declaration, all retired names, and entered table/column names.
 */
export declare function evolveOnOpen(storage: Storage, query: Query, tables: SQLiteTable[], declared: string[], fresh: boolean, record: (keys: Keys) => number, events: Events): {
    declaration: import("../tables/declaration.ts").Declaration;
    retired: Set<string>;
    entered: string[];
};
/**
 * Returns the earliest due table drop past the grace period among retired synced tables still present in SQLite and not in keep, under
 * the name it is stored as: retired names match ignoring ASCII case, as SQLite's. It never returns a table of Syncline, the Durable
 * Object, or SQLite, which a release taking such names may have recorded: dropping one would break the space for good, or fail at every
 * retry.
 */
export declare function nextDrop(query: Query, keep: string[]): {
    name: string;
    at: number;
} | undefined;
/** Drops a retired synced table whose grace period has expired (executed by upkeep chores, not on space open). */
export declare function dropRetired(query: Query, keep: string[], now?: number): void;
/**
 * Detects modified shared space bucket rules against recorded definitions (_syncline_rules).
 *
 * Tables with revised rules are scheduled for a rescan from the next commit version so devices re-download rows visible under new rules.
 * Newly entered tables are already scheduled for rescan. Spaces with no previously recorded rules store them without marking them changed.
 * Returns table names needing bucket row recounts (newly recorded, modified, or entered tables).
 * @see https://electric-sql.com/docs/guides/shapes
 */
export declare function reviseRules(query: Query, tables: SQLiteTable[], buckets: Buckets, record: (keys: Keys) => number, entered: ReadonlySet<string>): string[];
export {};
//# sourceMappingURL=evolution.d.ts.map