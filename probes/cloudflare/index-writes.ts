import { untilJson, withWorker } from './deploy.ts';

/**
 * Probes, on a live Durable Object, whether an UPDATE setting an indexed column to the value it already holds bills that index's
 * entry as a written row: SQLite chooses the indexes an UPDATE maintains from its SET list when preparing it, not from the values,
 * and workerd counts every index entry inserted. Deploys index-writes-worker.ts (via deploy.ts) and deletes it when finished; writes
 * under 20 billed rows.
 * Usage (repo root): node probes/cloudflare/index-writes.ts
 * @see https://github.com/sqlite/sqlite/blob/version-3.53.4/src/update.c#L569-L588
 * @see https://github.com/cloudflare/workerd/blob/v1.20261104.1/patches/sqlite/0001-row-counts-plain.patch
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 */

await withWorker('index-writes-wrangler.jsonc', async ({ secret, url }) => {
  console.log(JSON.stringify(await untilJson(`${url}?${new URLSearchParams({ secret })}`), null, 2));
});
