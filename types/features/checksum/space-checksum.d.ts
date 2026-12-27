import type { TableReads } from '../../cloud/batches.ts';
import type { Checksum } from '../../protocol/messages.ts';
/**
 * Computes a checksum segment starting at cursor, up to limit rows (capped at rangeRows).
 * The cursor is next returned from the previous segment: the reader scan position,
 * continuing in full-scan order (table name, primary key). Continues across table additions
 * or removals across deployments; if the starting table is no longer synced, resumes from the next
 * table name; empty string (from start) or unrecognized cursors start from the first table.
 */
export declare function spaceChecksum(tables: Pick<TableReads, 'order' | 'rows' | 'key'>, cursor: string, limit?: number): Checksum;
//# sourceMappingURL=space-checksum.d.ts.map