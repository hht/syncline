import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { account, cloudflare, untilJson, withWorker, wranglerBin } from './deploy.ts';

/**
 * Probes how large a chunk d1Exporter can write in one batch: the documented limits cap each statement (100 bound parameters,
 * 100,000 bytes of SQL, 2,000,000 bytes per row) and each batch call at 30 seconds, but give no limit on statements per batch or on
 * a batch's payload. Writes chunks of up to 20,000 rows (the most an export chunk scans), a chunk of large rows, one row near the
 * row limit, then clears 20,000 rows, printing how long each batch took. Then fills one space with 1,000,000 rows and sets a
 * column of all of them to null and clears them, each one statement, as a column leaving sync or a reset snapshot does in a large
 * space. Creates a D1 database and deploys d1-worker.ts (via deploy.ts), deleting both when finished. Writes about 5,100,000 billed
 * rows, within the Workers Paid plan's 50,000,000 included writes a month.
 * Usage (repo root): node probes/cloudflare/d1-batch.ts
 * @see https://developers.cloudflare.com/d1/platform/limits/
 */

const here = import.meta.dirname;
const database = `syncline-probe-${randomUUID().slice(0, 8)}`;
const config = join(here, 'd1-wrangler.generated.jsonc');
const { result } = await cloudflare(`/accounts/${account()}/d1/database`, { name: database });
const id = (result as { uuid: string }).uuid;
try {
  writeFileSync(
    config,
    JSON.stringify({
      main: 'd1-worker.ts',
      compatibility_date: '2026-09-30',
      d1_databases: [{ binding: 'DB', database_name: database, database_id: id }],
    }),
  );
  await withWorker('d1-wrangler.generated.jsonc', async ({ secret, url }) => {
    const write = (space: string, rows: number, chars: number, op = 'put', offset = 0) =>
      untilJson(`${url}?${new URLSearchParams({ secret, space, rows: String(rows), chars: String(chars), op, offset: String(offset) })}`);
    const cases: [string, string, number, number, string?][] = [
      ['1,000 rows of 25 chars', 'a', 1000, 25],
      ['5,000 rows of 25 chars', 'b', 5000, 25],
      ['20,000 rows of 25 chars', 'c', 20_000, 25],
      ['20,000 rows of 25 chars, all updates', 'c', 20_000, 25],
      ['250 rows of 2,000 chars', 'd', 250, 2000],
      ['1 row of 1,900,000 chars', 'e', 1, 1_900_000],
      ['clear 20,000 rows', 'c', 0, 0, 'clear'],
    ];
    for (const [label, space, rows, chars, op] of cases) console.log(label, JSON.stringify(await write(space, rows, chars, op)));
    const started = Date.now();
    for (let offset = 0; offset < 1_000_000; offset += 20_000) await write('big', 20_000, 25, 'put', offset);
    console.log(`filled 1,000,000 rows in ${Math.round((Date.now() - started) / 1000)} s`);
    console.log('null a column of 1,000,000 rows', JSON.stringify(await write('big', 0, 0, 'null')));
    console.log('clear 1,000,000 rows', JSON.stringify(await write('big', 0, 0, 'clear')));
  });
} finally {
  rmSync(config, { force: true });
  execFileSync(wranglerBin, ['d1', 'delete', database, '-y'], { cwd: here, stdio: 'inherit' });
}
