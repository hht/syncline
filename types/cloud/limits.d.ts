/**
 * Maximum number of rows modified in a single server write in a shared space, including cascade deletes.
 * Each row updates bucket indexes and row counts, which consumes significantly more CPU than in a private space.
 * Bounded to keep transactions within CPU execution limits.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 * @see probes/cloudflare/shared-write.ts
 */
export declare const sharedWriteRows = 10000;
/**
 * Most answers a streamed HTTP pull carries (each about a chunk, `chunkLimit`), the device resuming with the last one's cursor: a
 * Durable Object produces a stream ahead of the pace the device reads at until the runtime stops reading it (after about 57 MiB for a
 * reader that stopped), so this bounds what a slow device leaves buffered, the CPU one request takes, and the cached pulls an entry
 * Worker chains into one shared space response.
 * @see probes/cloudflare/stream.ts
 */
export declare const streamAnswers = 32;
/**
 * How long a running entry stays leased: an alarm invocation cannot run longer (15-minute wall-time limit), so a leased entry is
 * never run twice at once, and an entry orphaned by a reset runs again at most this long after its run started.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const lease: number;
/** Maximum duration to await fanout delivery to a single broadcast shard before timing out. */
export declare const notifyTimeout = 10000;
/**
 * Maximum UTF-8 byte length of a raw push payload accepted by the cloud before JSON parsing.
 * Rejects oversized payloads upfront to prevent isolate resets from exceeding Durable Object CPU limits during JSON parsing.
 * Only ever raised, as `writeBytes` is: a push of writes a device made under a higher limit would be refused on every retry.
 * @see probes/cloudflare/push-size.ts
 */
export declare const pushBytes: number;
/**
 * Maximum number of SQLite rows scanned in a single private space pull chunk or catch-up response, including skipped commits, each row
 * read once: a chunk stops once it reaches the budget, past it by at most one batch (batchRows, and the row a statement steps ahead).
 * A chunk carrying a checksum segment reads that segment's rows besides, up to rangeRows.
 * Bounds per-request read work and billing regardless of space history or table size.
 */
export declare const readRows = 20000;
/**
 * Approximate body byte budget read into memory in a single database batch during pulls, notifications, or checksums.
 * Bounded well below the Durable Object memory ceiling.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const readBytes = 1000000;
/** Maximum number of rows or commits fetched from SQLite per query batch. */
export declare const batchRows = 100;
/**
 * Commit log size threshold in bytes for triggering background truncation.
 * Log truncation trims the oldest commits to three quarters of this threshold while preserving the head commit.
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 */
export declare const commitFloor: number;
/** Maximum commits one commit log truncation step deletes; the next step continues from the new floor. */
export declare const truncateRows = 10000;
/** Maximum commit log key bytes one truncation step deletes; the next step continues from the new floor. */
export declare const truncateBytes: number;
/**
 * Maximum UTF-8 byte length of a private space HTTP pull request body.
 * Requests exceeding this limit return HTTP 413 to prevent isolate out-of-memory errors before parsing.
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export declare const pullBytes: number;
/**
 * Maximum byte length of a Durable Object name that reaches the object: longer names leave ctx.id.name undefined, so a shared space's
 * name with its longest shard suffix (#index) must fit.
 * @see https://developers.cloudflare.com/durable-objects/api/id/#name
 */
export declare const nameBytes = 1024;
/**
 * Latest alarm time Cloudflare takes: it converts the time to nanoseconds in a signed 64-bit integer. It also truncates the time to
 * whole milliseconds and refuses 0 and before.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/jsg/value.h#L1261
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/src/workerd/api/actor-state.c++#L472
 */
export declare const maxAlarm = 9223372036854;
//# sourceMappingURL=limits.d.ts.map