import { randomUUID } from 'node:crypto';
import { untilJson, withWorker } from './deploy.ts';
import { sleep, tailCalls } from './device.ts';

/**
 * Probes the CPU time of one large write of large rows on live Cloudflare, with and without RETURNING on each row: in a fresh space per
 * case, fills note with 9,500 rows of about 1,300 bytes, each past what a 4 KiB page of a WITHOUT ROWID table keeps in place, then
 * upserts 2,831 more and 7,169 rows of about 150 bytes in one transaction, twice. Cases: raw SQL with random keys, without and with
 * RETURNING; with RETURNING and ordered keys; and a server write (`mutate`) with random keys. wrangler tail reports each invocation's CPU
 * time (under 100 ms omitted), in the order the cases run. Writes about 120,000 billed rows, 0.24% of the 50 million a month the Workers
 * Paid plan includes. Usage (repo root): node probes/cloudflare/returning.ts
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 * @see https://sqlite.org/fileformat2.html#b_tree_pages
 */

const cases = [
  ['raw', false],
  ['returning', false],
  ['returning', true],
  ['mutate', false],
] as const;

await withWorker('wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  await tailCalls(name, onCleanUp);
  for (const [how, ordered] of cases) {
    const space = randomUUID();
    const notes = (via: string, from: number, large: number, small: number) =>
      untilJson(
        `${url}/notes?${new URLSearchParams({ space, secret, how: via, ordered: String(ordered), from: String(from), large: String(large), small: String(small) })}`,
      );
    for (let from = 0; from < 9500; from += 2375) await notes('raw', from, 2375, 0);
    for (const from of [9500, 19_500]) {
      const startedAt = performance.now();
      const result = await notes(how, from, 2831, 7169);
      console.log(
        `${how}${ordered ? ' ordered' : ''} keys, write at ${from} rows: ${JSON.stringify(result)} in ${Math.round(performance.now() - startedAt)} ms`,
      );
      await sleep(3000);
    }
  }
  // Tail log events arrive with a delay.
  await sleep(30_000);
});
