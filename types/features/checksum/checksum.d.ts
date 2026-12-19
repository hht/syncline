/**
 * Checksum of rows in a space: sum of row hashes (modulo 2^32).
 * Segmented in full-scan order; cloud computes a segment on demand, device computes the corresponding
 * local segment and verifies: mismatch indicates a bug or storage corruption causing divergence, catching
 * issues missed by tests.
 * A row hash evaluates device-visible values: table name and non-null columns serialized as sorted-column
 * JSON under FNV-1a; null columns are omitted, matching newly added columns across schema version differences.
 * What it shouldn't know: where rows are read from, what to do upon mismatch.
 * @see https://docs.powersync.com/architecture/powersync-protocol
 */
/**
 * Maximum rows per segment (or fewer if requested by the device): 1 million 2-column rows take roughly
 * 3.6s and 9-column rows roughly 7s CPU on Cloudflare; 20,000 rows complete in under 0.2s.
 */
export declare const rangeRows = 20000;
export declare const rowHash: (table: string, row: Record<string, unknown>) => number;
/** Serialized text of a row used for hashing: table name and non-null columns as column-name sorted JSON. */
export declare function rowText(table: string, row: Record<string, unknown>): string;
export declare const plus: (sum: number, hash: number) => number;
/** Sum of row hashes. */
export declare const checksumOf: (hashes: Iterable<number>) => number;
//# sourceMappingURL=checksum.d.ts.map