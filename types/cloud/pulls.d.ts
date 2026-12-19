import type { Checksum, Chunk, Poke } from '../protocol/messages.ts';
import type { PullRequest } from '../protocol/pull-url.ts';
import type { TableReads } from './batches.ts';
import type { Commits } from './commits.ts';
import { type HeldWrites } from './held.ts';
import type { Reader } from './reader.ts';
/**
 * Emits pull chunks for private spaces: determines starting point here (null cookie or unrecognized cookie/cursor triggers a full pull; otherwise incremental, resuming mid-pull across chunks);
 * reader bounds how far each step advances, and this module constructs the resulting chunk.
 * Each chunk provides current row values at read time (subsequent chunks overwrite earlier ones), staged locally until the final chunk lands atomically to match the cloud head;
 * refetching from scratch leaves local cookies and pending writes intact until completion.
 * The final chunk carries lmids for clients (specified clients for HTTP pulls, or clients active since cookie for catch-up), allowing devices to discard confirmed pending writes.
 * Each chunk reads at most `readRows` rows and yields at most `limit` op characters (JSON, opChars).
 * What this module should not know: how changes are read, how writes are executed or logged, or shared space chunking.
 */
/** Computes an on-demand checksum slice starting from cursor (pluggable feature, supplied by root via spaceChecksum). */
export type SpaceChecksum = (tables: TableReads, cursor: string, rows: number | undefined) => Checksum;
/**
 * Pull reporting interface: attaches held writes to final chunks (from earliest pending per client or since version),
 * computes on-demand checksums from cursor (omitted if checksum feature not installed), and provides database size for progress estimation.
 */
type Report = {
    databaseSize: () => number;
    held: Pick<HeldWrites, 'from' | 'since'>;
    checksum?: ((cursor: string, rows: number | undefined) => Checksum) | undefined;
};
/**
 * Pulls one chunk, with `chars` its op characters; `catchUp` indicates initial connection handshake (omits explicit client list; see final
 * chunk handling).
 */
export declare function pull(commits: Commits, reader: Reader, request: PullRequest, limit: number, report: Report, catchUp: boolean): {
    chunk: Poke | Chunk;
    chars: number;
};
export {};
//# sourceMappingURL=pulls.d.ts.map