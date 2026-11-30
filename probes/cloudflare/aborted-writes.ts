import { randomUUID } from 'node:crypto';
import { account, cloudflare, untilJson, withWorker } from './deploy.ts';
import { sleep, tailCalls } from './device.ts';

/**
 * Probes whether Cloudflare bills the rows a statement wrote before the platform ended it for exceeding the CPU limit, as when an
 * upkeep alarm building a bucket rule's index on a very large table runs past `limits.cpu_ms` and retries once a day: neither the
 * Durable Object nor the D1 pricing page says. Deploys
 * shared-worker.ts (via deploy.ts, deleted when finished), fills bulk in two objects, copies 200 rows into sink in the control object
 * with a costly computation per row to time it, then copies every row in the other object, which runs past the default 30 seconds of
 * CPU partway through. Billed rows written come from the GraphQL Analytics API, read before the Worker is deleted, as they are
 * unreadable after: what the ended statement billed is the object's total less its fill and the start-up writes the control object shows (its total less its fill and copy), against the rows it reached by the timing.
 * Rows written: about 100,000 filled, plus what the ended statement billed, at most the 100,000 it would copy; 0.4% at most of the
 * 50 million a month the Workers Paid plan includes.
 * Usage (repo root): node probes/cloudflare/aborted-writes.ts [rows], defaults to 100000
 * @see https://developers.cloudflare.com/durable-objects/platform/pricing/
 * @see https://developers.cloudflare.com/d1/platform/pricing/
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */

const rows = Number(process.argv[2] ?? 100_000);
/** Rows the control object copies to time the computation. */
const timed = 200;
/** Rows a fill request inserts, keeping each invocation well within the default CPU limit. */
const batch = 50_000;

/** Billed rows written per object of namespace since the start of since's hour: periodic groups return rows only grouped by a dimension. */
async function billed(accountId: string, namespace: string, since: string) {
  const body = await cloudflare('/graphql', {
    query: `query($a: String!, $n: String!, $hour: Time!) { viewer { accounts(filter: { accountTag: $a }) {
      durableObjectsPeriodicGroups(limit: 10000, filter: { datetime_geq: $hour, namespaceId: $n }) { sum { rowsWritten } dimensions { objectId } } } } }`,
    variables: { a: accountId, n: namespace, hour: `${since.slice(0, 13)}:00:00Z` },
  });
  type Group = { sum: { rowsWritten: number }; dimensions: { objectId: string } };
  const groups = (body.data as { viewer: { accounts: { durableObjectsPeriodicGroups: Group[] }[] } } | undefined)?.viewer.accounts[0];
  if (!groups) throw new Error(`GraphQL analytics error: ${JSON.stringify(body.errors)}`);
  const per = new Map<string, number>();
  for (const { sum, dimensions } of groups.durableObjectsPeriodicGroups)
    per.set(dimensions.objectId, (per.get(dimensions.objectId) ?? 0) + sum.rowsWritten);
  return per;
}

const accountId = account();
const since = new Date().toISOString();
await withWorker('shared-wrangler.jsonc', async ({ name, secret, url, onCleanUp }) => {
  const target = (path: string, space: string, count: number, from = 0) =>
    `${url}${path}?${new URLSearchParams({ space, secret, from: String(from), count: String(count) })}`;
  const [control, ended] = [randomUUID(), randomUUID()];
  const filled = new Map<string, number>();
  for (const [space, total] of [
    [control, timed],
    [ended, rows],
  ] as const) {
    let written = 0;
    for (let from = 0; from < total; from += batch)
      written += (await untilJson(target('/bulk', space, Math.min(batch, total - from), from))) as number;
    filled.set(space, written);
  }
  await tailCalls(name, onCleanUp);
  console.log('control copy:', await untilJson(target('/sink', control, timed)));
  const response = await fetch(target('/sink', ended, rows));
  console.log(`ended copy: ${response.status} ${(await response.text()).slice(0, 120)}`);
  const after = (await untilJson(target('/sink', ended, 0))) as { id: string; held: number };
  console.log('ended object after:', after);
  const namespaces = (await cloudflare(`/accounts/${accountId}/workers/durable_objects/namespaces`)).result as {
    id: string;
    script: string;
    class: string;
  }[];
  const namespace = namespaces.find((each) => each.script === name && each.class === 'ProbeShared');
  if (!namespace) throw new Error(`No ProbeShared namespace found for ${name}`);
  // Analytics take from 7 to over 25 minutes to record a run: poll until both objects show and two readings match.
  let last = '';
  for (let minute = 0; minute < 45; minute += 1) {
    await sleep(60_000);
    const per = await billed(accountId, namespace.id, since);
    const reading = JSON.stringify([...per].sort());
    console.log(`  analytics after ${minute + 1} min: ${reading}`);
    if (per.size >= 2 && reading === last) break;
    last = reading;
  }
  console.log(`filled rows written as cursors counted: ${JSON.stringify([...filled])}; ended object ID ${after.id}`);
});
