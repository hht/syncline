import { type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { type Query } from '../sqlite/storage.ts';
import { type BucketRules } from './rules.ts';
/** Column alias used when reading back bucket membership for a row (in current values or RETURNING on delete): quoted to avoid collisions with table column names (which contain only letters, numbers, and underscores). */
export declare const bucketsAs = "\"buckets";
/**
 * Visibility scope for shared spaces: bucket rules define which buckets contain a row, while subscriptions define which buckets a device can observe.
 * A rule covers multiple tables, each with a static filter (using only columns from that table) and bucket columns (matching the rule parameter order);
 * a row satisfying the filter with non-null bucket columns belongs to the bucket `[ruleName, ...bucketColumnValues]`;
 * a table can belong to multiple rules, and a row can belong to multiple buckets. Subscriptions are derived from tokens at entry points (via integrator verify callbacks), one per device.
 * Canonical bucket format is unique: JSON array `[ruleName, ...params]` (JSON.stringify); cloud membership and subscription checks compare this format directly.
 * Subscription parameters strictly match bucket column storage types: text columns require strings, integer columns require safe integers, without implicit conversion ("7" and 7 identify distinct buckets; auto-coercion would silently hide data from buggy tokens); real/float bucket columns are rejected.
 * What this module should not know: how buckets fan out, how pulls read tables, or how commits are logged.
 * @see https://docs.powersync.com/usage/sync-rules
 */
/** Canonical bucket tuple: rule name followed by parameter values (bucket column values). */
export type Bucket = [rule: string, ...params: (string | number)[]];
/** Subscription: list of canonical bucket IDs, sorted lexicographically and deduplicated. */
export type Subscription = string[];
/** Canonical string representation of a bucket. */
export declare const bucketId: (bucket: Bucket) => string;
/**
 * Maximum UTF-8 byte size for a single canonical bucket string: each commit item carries its current buckets,
 * and chunking reserves space for post-write buckets; subscriptions must also accommodate each bucket.
 * Buckets with UUID parameters use ~50 bytes; writes producing longer bucket strings are rejected
 * (throwing Reject: device writes are held, server writes throw to caller).
 */
export declare const bucketBytes = 256;
/** Throws Reject if a write leaves a row in a bucket longer than bucketBytes. */
export declare function boundBuckets(table: string, ids: string[]): void;
/**
 * Query lane for scanning a table: `where` and `bindings` filter rows along this lane (using only this table's columns); shared spaces
 * scan one lane per bucket with `bucket` set to canonical ID and `fixed` giving each bucket column's value, which every row of the lane
 * holds; private spaces scan whole table without `bucket`.
 */
export type Lane = {
    bucket?: string;
    where: string;
    bindings: readonly unknown[];
    fixed?: ReadonlyMap<string, unknown>;
};
export declare class Buckets {
    #private;
    /**
     * Maximum byte expansion for commit item buckets: reserved during chunking. Pre-write buckets are already included;
     * each rule covering this table can add at most one post-write bucket (at most bucketBytes when parameterized),
     * with quotes escaped to two bytes in JSON.
     */
    readonly reserve: number;
    /**
     * Validates bucket rules against shared space synced tables: tables must be synced tables, bucket columns must exist on tables;
     * tables within a rule must declare identical bucket column counts and types; filters must not contain subqueries.
     * Filter SQL syntax is verified against storage in {@link check}.
     */
    constructor(tables: SQLiteTable[], rules: BucketRules);
    /**
     * Verifies filter SQL against storage (of one table, when given), then each table's membership SQL combining them, catching typos and
     * limits a filter meets alone but not combined (expression depth) before the first write, pull, or partial index uses it.
     */
    check(query: Query, only?: string): void;
    covers(table: string): boolean;
    /**
     * Generates SQL expression returning buckets containing this row (using only columns from this table, evaluated as one column to avoid schema changes):
     * one entry per covering rule, emitting [ruleName, ...params] when satisfied or NULL when not;
     * groups items in json_array batches to respect function argument limits, decoded via {@link idsOf}. Included in RETURNING clause on deletes to evaluate pre-delete state.
     * @see https://sqlite.org/lang_returning.html
     * @see https://sqlite.org/limits.html#max_function_arg
     */
    membership(table: string): string;
    /** Parses canonical bucket IDs from a membership SQL result, in rule name order. */
    idsOf(value: unknown): string[];
    /** Checks whether row membership intersects with the subscription. */
    visible(value: unknown, subscription: ReadonlySet<string>): boolean;
    /**
     * Evaluates current bucket memberships for a batch of rows: executes one query per table; returns lookup function by table and primary key.
     * Does not bound bucket sizes: a deployed rule may place existing rows in oversized buckets, and writes moving them out must still run.
     */
    now(query: Query, rows: [string, Record<string, unknown>][]): (table: string, key: Record<string, unknown>) => string[];
    /**
     * Builds query lanes for scanning subscribed buckets of a table: one lane per bucket covering this table, or restricted to `only` (newly added buckets).
     * Lane conditions match bucket rule partial index definitions so SQLite can utilize the index.
     * @see https://sqlite.org/partialindex.html#queries_using_partial_indexes
     */
    lanes(table: string, subscription: Subscription, only?: ReadonlySet<string>): Lane[];
    /**
     * Validates and canonicalizes a subscription derived from a token: rules must exist, parameter counts and types must match bucket columns;
     * each bucket must not exceed bucketBytes, and serialized JSON must not exceed subscriptionBytes. Throws if invalid, indicating an integrator verify implementation error.
     */
    subscribe(buckets: readonly unknown[]): Subscription;
    /** Returns canonical JSON representation of normalized bucket rules for a table: mismatches against stored definitions trigger table rescans. */
    definitionOf(table: string): string;
    /**
     * Defines cloud SQLite indexes for table bucket rules: one index per rule with filters or bucket columns, indexed by bucket columns then primary key columns, partial on rule filter.
     * A rule without a filter whose bucket columns are the leading primary key columns, in any order, gets none: a bucket fixes each of
     * them, so the primary key already orders its rows, and each index costs a billed row write per insert.
     * Index name embeds a fingerprint of the definition, its filter normalized as definitionOf reads it: rule changes generate new index
     * names while stale indexes are purged in upkeep, and an edit to spacing or case that normalizing drops keeps the index.
     * Each index names its `rule`.
     * @see https://sqlite.org/partialindex.html
     */
    indexes(table: string): {
        where?: string;
        rule: string;
        name: string;
        columns: string[];
    }[];
}
/**
 * Computes subscription fingerprint: SHA-256 hex digest of the canonical JSON representation.
 * Used in cache keys and pull positions; 32-bit hashes are avoided to prevent collisions across distinct subscriptions.
 * @see https://developer.mozilla.org/docs/Web/API/SubtleCrypto/digest
 */
export declare function subscriptionHash(subscription: Subscription): Promise<string>;
//# sourceMappingURL=buckets.d.ts.map