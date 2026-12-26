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
 * With `rowid`, it instead compares WITHOUT ROWID tables, which the export guide advises, with rowid tables of the same columns, as
 * SQLite advises them only for rows under about a twentieth of a page: per kind and round, how long chunks inserting and then
 * updating rows of 25, 2,000, and 1,000,000 characters took, the database size after each, how long reading each space took, and the
 * rows a plain insert and update of one row bill. That writes about 40,000 billed rows and stores about 90 MB until the database is
 * deleted, within the plan's 5 GB.
 * Usage (repo root): node probes/cloudflare/d1-batch.ts [rowid]
 * @see https://developers.cloudflare.com/d1/platform/limits/
 * @see https://sqlite.org/withoutrowid.html (section 4, when to use WITHOUT ROWID)
 */

type Call = (params: Record<string, string | number>) => Promise<unknown>;

/** Rows of each size: rows per chunk, and chunks, keeping a chunk of 1,000,000-character rows near 5 MB. */
const sizes = [
  { chars: 25, rows: 2000, chunks: 1 },
  { chars: 2000, rows: 1000, chunks: 1 },
  { chars: 1_000_000, rows: 5, chunks: 4 },
];

/** Inserts then updates rows of each size into one kind of table, printing each chunk's time and the size after it. */
async function compare(call: Call, round: number, table: string) {
  for (const { chars, rows, chunks } of sizes) {
    const space = `${table}-${round}-${chars}`;
    for (const [step, length] of [
      ['insert', chars],
      ['update', chars + 1],
    ] as const) {
      const results = [];
      for (let chunk = 0; chunk < chunks; chunk += 1)
        results.push(await call({ table, space, rows, chars: length, op: 'put', offset: chunk * rows }));
      console.log(round, table, chars, step, JSON.stringify(results));
    }
    console.log(round, table, chars, 'scan', JSON.stringify(await call({ table, space, op: 'scan' })));
  }
  console.log(
    round,
    table,
    'one row billed',
    JSON.stringify(await call({ table, space: `${table}-${round}-meta`, chars: 25, op: 'meta' })),
  );
}

const here = import.meta.dirname;
const database = `syncline-probe-${randomUUID().slice(0, 8)}`;
const config = join(here, 'd1-wrangler.generated.jsonc');
const { result } = await cloudflare(`/accounts/${account()}/d1/database`, { name: database });
const id = (result as { uuid: string }).uuid;
const deleteDatabase = () => {
  rmSync(config, { force: true });
  execFileSync(wranglerBin, ['d1', 'delete', database, '-y'], { cwd: here, stdio: 'inherit' });
};
writeFileSync(
  config,
  JSON.stringify({
    main: 'd1-worker.ts',
    compatibility_date: '2026-09-30',
    d1_databases: [{ binding: 'DB', database_name: database, database_id: id }],
  }),
);
await withWorker(
  'd1-wrangler.generated.jsonc',
  async ({ secret, url }) => {
    if (process.argv[2] === 'rowid') {
      const call: Call = (params) =>
        untilJson(
          `${url}?${new URLSearchParams({ secret, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) })}`,
        );
      // Alternating which kind goes first keeps drift in D1's latency from favoring one.
      for (const round of [1, 2])
        for (const table of round === 1 ? ['rowid', 'without'] : ['without', 'rowid']) await compare(call, round, table);
      return;
    }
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
  },
  deleteDatabase,
);
