import { untilJson, withWorker } from './deploy.ts';

/**
 * Probes what WITHOUT ROWID costs Syncline's cloud tables against rowid tables of the same columns, on live Durable Objects: a WITHOUT
 * ROWID table is an index b-tree, whose cells hold at most about 1,000 bytes on a 4 KB page against about 4,000 in a rowid table, so
 * larger rows spill into overflow pages, while a rowid table with a text key writes its key index too. For rows of each size, in a fresh
 * object per kind, size, and round: the database size after filling up to about 4 MB, how long inserting, scanning in key order (as pulls
 * do), reading 500 rows by key, and updating every row took, the rows each billed, and the rows one insert, update, and delete bill.
 * Deploys rowid-worker.ts (via deploy.ts) and deletes it, with its objects, when finished. Writes about 350,000 billed rows and reads
 * under 1,000,000, within the Workers Paid plan's 50,000,000 included writes a month, in about 1,800 object requests.
 * Usage (repo root): node probes/cloudflare/rowid.ts
 * @see https://sqlite.org/withoutrowid.html (section 4, when to use WITHOUT ROWID)
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 */

const sizes = [25, 500, 1000, 2000, 4000, 20_000, 1_000_000];

await withWorker('rowid-wrangler.jsonc', async ({ secret, url }) => {
  // Alternating which kind goes first keeps drift in latency from favoring one.
  for (const round of [1, 2])
    for (const chars of sizes)
      for (const kind of round === 1 ? ['rowid', 'without'] : ['without', 'rowid']) {
        const rows = Math.min(20_000, Math.max(5, Math.floor(4_000_000 / chars)));
        const result = await untilJson(
          `${url}?${new URLSearchParams({ secret, kind, round: String(round), chars: String(chars), rows: String(rows) })}`,
        );
        console.log(round, JSON.stringify(result));
      }
});
