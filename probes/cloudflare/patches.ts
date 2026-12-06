import { randomUUID } from 'node:crypto';
import { writeRows } from '../../src/protocol/limits.ts';
import { untilJson, withWorker } from './deploy.ts';
import { push, sleep, tailCalls } from './device.ts';

/**
 * Probes the CPU time of the largest pushed patch writes on live Cloudflare: the cloud sets only the columns of a patch that differ
 * from the stored row, comparing a patch of one column in its UPDATE's condition and reading the row first for several. Seeds child
 * rows in a fresh space per table via server writes (worker.ts, deleted when finished), then pushes one write patching every row: on
 * the narrow table writeRows - 1 rows of one column, giving the stored indexed parent_id (no write), then setting it to NULL (an update
 * rewriting the index entry per row); on the wide table as many rows as fit in about 8 MiB, each read first, giving all 16 columns new
 * values (8 of them indexed) and the stored parent_id.
 * wrangler tail reports each invocation's CPU time (seeding included, under 100 ms omitted); past 30 s an invocation resets the object
 * and the device's retries fail the same way, stalling the write for good. Writes about 1,000,000 billed rows, 2% of the 50 million
 * a month the Workers Paid plan includes. Usage (repo root): node probes/cloudflare/patches.ts
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 */

const seedBatch = 10_000;
const columns = 'abcdefghpqrsuvwx'.split('');

/** Seeds rows 0 to count - 1 of a child table (narrow or wide, worker.ts) in a fresh space, returning its device token. */
async function seeded(url: string, secret: string, child: 'narrow' | 'wide', count: number) {
  const space = randomUUID();
  for (let from = 0; from < count; from += seedBatch) {
    const batch = String(Math.min(seedBatch, count - from));
    await untilJson(`${url}/seed?${new URLSearchParams({ space, secret, child, from: String(from), count: batch })}`);
  }
  return `${space}.${secret}`;
}

async function narrow(url: string, secret: string) {
  const rows = writeRows - 1;
  const token = await seeded(url, secret, 'narrow', rows);
  const patches = (parent: string | null) =>
    Array.from({ length: rows }, (_, n) => ({ op: 'patch', table: 'narrow', row: { id: String(n), parent_id: parent } }));
  console.log(`patched ${rows} narrow rows, parent_id unchanged: ${await push(url, token, patches('p'), 1)}`);
  console.log(`patched ${rows} narrow rows, parent_id set to NULL: ${await push(url, token, patches(null), 2)}`);
}

async function wide(url: string, secret: string) {
  const patch = (n: number) => ({
    op: 'patch',
    table: 'wide',
    row: { id: String(n), parent_id: 'p', ...Object.fromEntries(columns.map((column) => [column, `${column}${n}`.padEnd(32, '-')])) },
  });
  const rows = Math.min(writeRows - 1, Math.floor((8 * 1024 * 1024) / JSON.stringify(patch(1e5)).length));
  const token = await seeded(url, secret, 'wide', rows);
  const changes = Array.from({ length: rows }, (_, n) => patch(n));
  console.log(`patched ${rows} wide rows, 16 columns changed (8 indexed): ${await push(url, token, changes, 1)}`);
}

await withWorker('wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  await tailCalls(name, onCleanUp);
  await narrow(url, secret);
  await wide(url, secret);
  await sleep(30_000);
});
