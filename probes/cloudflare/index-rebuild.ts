import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { untilJson, withWorker, wranglerBin } from './deploy.ts';
import { sleep, tailCalls } from './device.ts';

/**
 * Probes the CPU time a shared space spends building a bucket rule's index on live Cloudflare: when a deploy adds a filtered rule or
 * changes its filter on an existing table, the upkeep task builds the index in one CREATE INDEX statement in an alarm, so past the CPU
 * limit (30 seconds by default, alarms included) that alarm fails on every try. Deploys shared-worker.ts (via deploy.ts, deleted when
 * finished) with an unfiltered rule, fills one space per size straight into storage, redeploys with a filter, which names a new index,
 * wakes each space with one request, waits for its alarm, and reads the index list; wrangler tail prints each heavy invocation's CPU time.
 * Local workerd does not enforce CPU limits, and its disk is faster than a Durable Object's.
 * Rows written: each size three times (inserted with the unfiltered rule's index, then indexed again), 3,000,000 for the default
 * sizes, 6% of the 50 million a month the Workers Paid plan includes.
 * Usage (repo root): node probes/cloudflare/index-rebuild.ts [rows ...], defaults to 200000 800000
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 * @see https://sqlite.org/partialindex.html
 */

const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [200_000, 800_000];
/** Rows a fill request inserts, keeping each invocation well within the CPU limit. */
const batch = 50_000;

await withWorker('shared-wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  const spaces = sizes.map((rows) => ({ rows, space: randomUUID() }));
  const target = (path: string, space: string, query: Record<string, string> = {}) =>
    `${url}${path}?${new URLSearchParams({ space, secret, ...query })}`;
  for (const { rows, space } of spaces) {
    for (let from = 0; from < rows; from += batch) {
      const response = await fetch(target('/fill', space, { from: String(from), count: String(Math.min(batch, rows - from)) }));
      if (!response.ok) throw new Error(`fill failed at row ${from}: ${response.status} ${(await response.text()).slice(0, 200)}`);
    }
    console.log(`filled ${rows} rows:`, await untilJson(target('/shape', space)));
  }
  const where = "status = 'open'";
  execFileSync(
    wranglerBin,
    ['deploy', '--config', 'shared-wrangler.jsonc', '--name', name, '--var', `SECRET:${secret}`, '--var', `WHERE:${where}`],
    { cwd: import.meta.dirname, encoding: 'utf8' },
  );
  await tailCalls(name, onCleanUp);
  for (const { rows, space } of spaces) {
    const startedAt = performance.now();
    const woken = await untilJson(target('/shape', space));
    const took = Math.round(performance.now() - startedAt);
    // The upkeep alarm builds the index right after the start; tail delivers events a few seconds late.
    await sleep(15_000);
    const built = await untilJson(target('/shape', space));
    console.log(`${rows} rows, woken (${took} ms round trip):`, woken, 'then:', built);
  }
});
