import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Change } from '../protocol/messages.ts';
/**
 * Schema declaration and wire representation for synced tables; the device core judges compatibility against them.
 * Tables and columns used by devices must exist in the cloud sync schema with matching types, primary keys, and foreign keys.
 * Columns nullable on the device cannot be declared non-null on the cloud.
 * Additional cloud tables or columns are stored locally in _extra or _syncline_unknown.
 * Retired tables or columns cannot re-enter sync.
 * Connection URLs carry a short schema fingerprint in headers or subprotocols.
 * Schema mismatches close WebSockets with schemaMismatch, directing the device to pull over HTTP;
 * HTTP pulls return schemaConflict with the full cloud schema for the client handshake.
 * Compatible schemas adopt the cloud fingerprint; retired references prompt app updates; ahead schemas retry with backoff.
 * Read-only tables are omitted from declaration fingerprints and enforced on the server.
 * @see https://zero.rocicorp.dev/docs/schema
 * @see https://protobuf.dev/programming-guides/proto3/#reserved
 * @see https://developers.cloudflare.com/workers/platform/limits/
 */
export declare const schemaPrefix = "schema.";
export declare const schemaHeader = "Syncline-Schema";
export declare const schemaMismatch = 4003;
export declare const schemaConflict = 412;
type TableShape = {
    columns: Record<string, string>;
    key: string[];
    references: string[];
};
/** Returns the tables of a schema option, a record such as a module namespace object; throws naming the option for any other value. */
export declare const tablesOf: (schema: unknown, option: string) => SQLiteTable<import("drizzle-orm/sqlite-core").TableConfig>[];
/** Returns a list option of Drizzle SQLite tables, such as readOnly; throws naming the option for any other value. */
export declare function tableList(list: unknown, option: string, shape?: string): SQLiteTable[];
/**
 * Returns the retired option: names of tables and of columns ("table.column") as tables declare them; throws for any other value, and, in
 * any case, as SQLite matches names, for a table of Syncline (_syncline_), of the Durable Object (_cf_), or of SQLite (sqlite_), or the
 * device's _extra column, which retiring would drop: the space's own state, or rows of the device.
 */
export declare function retiredOf(retired: unknown): string[];
/** Synced schema declaration mapping table names to shapes. */
export type Declaration = Record<string, TableShape>;
/** Incompatibility result: retired references require app updates; ahead references wait for cloud deployment. */
export type Incompatibility = {
    kind: 'retired' | 'ahead';
    names: string[];
};
/** Schema incompatibility error thrown by the client handshake. */
export declare class SchemaMismatch extends Error {
    readonly kind: Incompatibility['kind'];
    readonly names: string[];
    constructor({ kind, names }: Incompatibility);
}
/**
 * Computes a deterministic hash fingerprint of a schema declaration.
 * Tables, columns, and foreign keys are sorted canonically so declarations match regardless of definition order.
 * Retired names are excluded from the hash so additions do not trigger unnecessary round-trips.
 */
export declare function schemaFingerprint(declaration: Declaration): string;
/** Validates that declared tables and columns do not include retired names (ignoring case, as SQLite names do), throwing if revived. */
export declare function refuseRetired(tables: SQLiteTable[], retired: ReadonlySet<string>): void;
/**
 * Resolves read-only table names, verifying that each table is declared in synced tables
 * and does not reference writable parent tables to avoid cascade delete anomalies.
 */
export declare function readOnlyOf(tables: SQLiteTable[], readOnly: SQLiteTable[]): ReadonlySet<string>;
/**
 * Returns the atomic option as column groups to upload together: each group at least two Drizzle columns of one synced, writable
 * table, none in its primary key, none in two groups or twice in one; throws naming the rule a group breaks. Groups sharing a column
 * are refused rather than kept: a write to one would upload the shared column's value past a concurrent write to the other, so only
 * their union stays whole.
 */
export declare function atomicOf(tables: SQLiteTable[], readOnly: ReadonlySet<string>, atomic: unknown): {
    table: string;
    columns: string[];
}[];
/** Finds the first read-only table touched by a list of changes, returning undefined if none match. */
export declare const readOnlyIn: (changes: Change[], readOnly: ReadonlySet<string>) => string | undefined;
/** Extracts a canonical schema declaration from Drizzle table definitions. */
export declare function declare(tables: SQLiteTable[]): Declaration;
/**
 * Filters out changes targeting retired tables or columns when applying cloud pushes.
 * Patches reduced to only primary keys are omitted entirely. Names match ignoring ASCII case: a device spells a name as it stored it,
 * which a retired name the space never stored, or has dropped, cannot be resolved to.
 */
export declare function withoutRetired(changes: Change[], retired: ReadonlySet<string>, declaration: Declaration, onDropped?: (names: string[]) => void): Change[];
/** Splits a retired name into table and optional column name. */
export declare function tableAndColumn(name: string): [string, string | undefined];
export {};
//# sourceMappingURL=declaration.d.ts.map