import { randomUUID } from 'node:crypto';
import { withWorker } from './deploy.ts';
import { pull, sleep } from './device.ts';

/**
 * Probes eraseSpace on Cloudflare: seeds rows in a new space, erases it, pulls several times (any row means the erase did not take
 * effect, as when aborting discards an unflushed deleteAll), then restores it to a time before the erase and pulls. Rows after the
 * restore mean an erased space stays restorable within the platform's 30-day window; a control space, never erased, is restored the
 * same way to tell that from a young space having no history yet. Deploys worker.ts (via deploy.ts, deleted when finished).
 * Usage (repo root): node probes/cloudflare/erase.ts
 * @see https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api
 */

/** Counts the rows a full pull returns. */
const rows = async (url: string, token: string) => (await pull(url, token)).patch.filter((op) => op.op === 'put').length;

/** Calls an endpoint of worker.ts, returning the Worker's time when it answered. */
async function call(url: string, path: string, params: Record<string, string>) {
  const response = await fetch(`${url}${path}?${new URLSearchParams(params)}`);
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} failed: ${response.status} ${text.slice(0, 300)}`);
  return (JSON.parse(text) as { now: number }).now;
}

/** Restores space to at, reporting the rows a pull then returns or the platform's error. */
async function restore(url: string, secret: string, space: string, at: number) {
  try {
    await call(url, '/restore', { space, secret, at: String(at) });
    return `${await rows(url, `${space}.${secret}`)} rows`;
  } catch (error) {
    return String(error);
  }
}

await withWorker('wrangler.jsonc', async ({ secret, url }) => {
  // The control space is seeded and restored the same way but never erased, telling a restore the erase prevents from one a young space cannot do.
  // The staged space has a restore staged, as a failed restoreSpace call leaves it, when it is erased: rows after the erase mean the
  // erase's restart applied that restore.
  const [space, control, staged] = [randomUUID(), randomUUID(), randomUUID()];
  const seed = (name: string) => call(url, '/seed', { space: name, secret, child: 'narrow', from: '0', count: '3' });
  const [seeded, controlSeeded, stagedSeeded] = [await seed(space), await seed(control), await seed(staged)];
  console.log(`seeded: ${await rows(url, `${space}.${secret}`)} rows`);
  // A new space has no restorable history for about its first minute: erases 120 seconds after seeding and restores to 90 seconds after,
  // inside the history and 30 seconds clear of the erase.
  await sleep(120_000);
  const erased = await call(url, '/erase', { space, secret });
  for (const wait of [0, 2_000, 10_000]) {
    await sleep(wait);
    console.log(`erased, pulled ${Date.now() - erased} ms later: ${await rows(url, `${space}.${secret}`)} rows`);
  }
  console.log(`erased space restored to before the erase: ${await restore(url, secret, space, seeded + 90_000)}`);
  console.log(`control space restored to the same point after seeding: ${await restore(url, secret, control, controlSeeded + 90_000)}`);
  await call(url, '/stage', { space: staged, secret, at: String(stagedSeeded + 90_000) });
  const first = await call(url, '/erase', { space: staged, secret }).then(
    () => 'resolved',
    (error: unknown) => String(error),
  );
  console.log(`erase with a restore staged: ${first}; then ${await rows(url, `${staged}.${secret}`)} rows`);
  await call(url, '/erase', { space: staged, secret });
  console.log(`erased again: ${await rows(url, `${staged}.${secret}`)} rows`);
});
