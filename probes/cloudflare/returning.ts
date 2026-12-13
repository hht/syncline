import { randomUUID } from 'node:crypto';
import { untilJson, withWorker } from './deploy.ts';
import { connect, next, sleep, tailCalls } from './device.ts';

/**
 * Probes the CPU time of one large write of large rows on live Cloudflare, with and without RETURNING on each row: in a fresh space per
 * case, fills note with 9,500 rows of about 1,300 bytes, each past what a 4 KiB page of a WITHOUT ROWID table keeps in place, then
 * upserts 2,831 more and 7,169 rows of about 150 bytes in one transaction, twice. Cases: raw SQL with random keys, without and with
 * RETURNING; with RETURNING and ordered keys; and a server write (`mutate`) with random keys. Then a device pushes the same: 9,500 large
 * rows in 4 writes, 2,831 large and 7,169 small rows in one write, twice, and deletes 10,000 of the large rows in one write. wrangler tail
 * reports each invocation's CPU time (under 100 ms omitted), in the order the cases run. Writes about 170,000 billed rows, 0.34% of the
 * 50 million a month the Workers Paid plan includes. Usage (repo root): node probes/cloudflare/returning.ts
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
  await pushes(url, secret, onCleanUp);
  // Tail log events arrive with a delay.
  await sleep(30_000);
});

/**
 * Pushes from a device what the cases write: 9,500 large rows in 4 writes, 2,831 large and 7,169 small rows in one write, twice, then
 * deletes 10,000 of the large rows in one write. One connection carries every push: connecting pulls the whole space, which grows to
 * megabytes of large rows.
 */
async function pushes(url: string, secret: string, onCleanUp: (stop: () => void) => void) {
  const socket = await connect(url, `${randomUUID()}.${secret}`);
  onCleanUp(() => socket.close());
  const put = (id: string, large: boolean) => ({ op: 'put', table: 'note', row: { id, body: id.padEnd(large ? 1300 : 150, '.') } });
  const large: string[] = [];
  let id = 0;
  /** Pushes mutation `id` of client probe and waits for the message confirming it, past any other message. */
  const pushed = async (label: string, changes: unknown[]) => {
    id += 1;
    const sentAt = performance.now();
    socket.send(JSON.stringify([{ client: 'probe', id, changes }]));
    for (;;) {
      const reply = await next(socket, 180_000);
      if ('failure' in reply) throw new Error(`push ${label}: ${reply.failure}`);
      // A hint, sent when the commit's patch is too large to send inline, also follows the commit.
      const confirmed = JSON.parse(reply.message) as { hint?: unknown; lmids?: Record<string, number>; held?: unknown[] };
      if (confirmed.held?.length) throw new Error(`push ${label} held: ${reply.message.slice(0, 300)}`);
      if (confirmed.hint !== undefined || confirmed.lmids?.probe === id) break;
    }
    console.log(`push ${label}: confirmed in ${Math.round(performance.now() - sentAt)} ms`);
    await sleep(3000);
  };
  for (let part = 1; part <= 4; part += 1) {
    const keys = Array.from({ length: 2375 }, () => randomUUID());
    large.push(...keys);
    await pushed(
      `fill ${part} of 4`,
      keys.map((key) => put(key, true)),
    );
  }
  for (const round of [1, 2]) {
    const keys = Array.from({ length: 2831 }, () => randomUUID());
    large.push(...keys);
    const small = Array.from({ length: 7169 }, () => put(randomUUID(), false));
    await pushed(`write ${round}, random keys`, [...keys.map((key) => put(key, true)), ...small]);
  }
  const doomed = large.sort(() => Math.random() - 0.5).slice(0, 10_000);
  await pushed(
    'delete of 10,000 large rows, random keys',
    doomed.map((key) => ({ op: 'del', table: 'note', key: { id: key } })),
  );
}
