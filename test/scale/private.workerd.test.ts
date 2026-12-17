import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { retiredGrace } from '../../src/cloud/evolution.ts';
import { readRows, truncateBytes, truncateRows } from '../../src/cloud/limits.ts';
import { Space } from '../../src/cloud/space.ts';
import { spaceChecksum } from '../../src/features/checksum/space-checksum.ts';
import { writeRows } from '../../src/protocol/limits.ts';
import { chunkLimit, type Poke, socketLimit } from '../../src/protocol/messages.ts';
import type { PullRequest } from '../../src/protocol/pull-url.ts';
import { expectBounded, fillCommits, fillRows, measured, type Reads, readBound, scale } from '../worker/test-reads.ts';
import { note, plan, tag } from '../worker/test-worker.ts';

// Private space per-entrypoint rowsRead bounds independent of scale: seeds 20k items (scale) across commits, tables, held writes, and child tables.

// The tables TestSpace declares, so the Space built on its storage finds them unchanged.
const tables = [note, tag, plan];

/** Runs body within a new space object. */
const inSpace = <T>(body: Parameters<typeof measured<T>>[1]) => measured(env.SPACE.getByName(crypto.randomUUID()), body);

/** A commit that modified only a table that left sync (pre-deployment recorded item). */
const departed = `'[["archived",{"id":"k' || i || '"}]]'`;
const put = (id: string) => ({ op: 'put' as const, table: 'note', row: { id, text: 't' } });

/**
 * Pulls chunks along next from cookie to final chunk (request passed every round, e.g. client list):
 * returns peak rowsRead and char count across requests, total request count, and final chunk.
 */
function pullToEnd(space: Space, cookie: ReturnType<Space['head']>, reads: Reads, request: Partial<PullRequest> = {}) {
  const most = { reads: 0, chars: 0, requests: 0 };
  for (let cursor: string | undefined; most.requests < scale; ) {
    reads.reset();
    const chunk = space.pull({ ...request, cookie, ...(cursor === undefined ? {} : { cursor }) }, chunkLimit);
    most.requests += 1;
    most.reads = Math.max(most.reads, reads.total);
    most.chars = Math.max(most.chars, JSON.stringify(chunk).length);
    if ('cookie' in chunk) return { ...most, last: chunk };
    expect(chunk.next, 'advances on every request').not.toBe(cursor);
    cursor = chunk.next;
  }
  throw new Error(`exceeded ${scale} requests without reaching final chunk`);
}

for (const [label, keys] of [
  ['touching only tables that left sync', departed],
  ['modifying the same row repeatedly with subsequent items skipped as already emitted', `'[["note",{"id":"a"}]]'`],
] as const)
  test(`incremental pull: H commits after cookie are skipped (${label}), rowsRead per chunk request has upper bound`, () =>
    inSpace(({ raw, storage, reads }) => {
      const space = new Space(storage, tables);
      const cookie = space.head();
      fillCommits(raw, scale, keys);
      const most = pullToEnd(space, cookie, reads);
      expectBounded(most.reads, `${scale} commits after cookie across ${most.requests} requests`);
    }));

for (const [label, text, limit] of [
  ['about 100 rows fill its characters', 'hex(randomblob(50))', 10_000],
  ['small rows reach its row budget before its characters run out', "''", chunkLimit],
] as const)
  test(`full pull first chunk (${label}): rowsRead has upper bound independent of table row count`, () =>
    inSpace(({ raw, storage, reads }) => {
      const space = new Space(storage, tables);
      fillRows(raw, 'note', scale, `'n' || i, ${text}`);
      reads.reset();
      expect(space.pull({ cookie: null }, limit)).toHaveProperty('next');
      expectBounded(reads.total, `table has ${scale} rows`);
    }));

/** Pulls from `request` to the final chunk, returning the rows read by all its requests. */
function readToEnd(space: Space, request: PullRequest, reads: Reads) {
  reads.reset();
  for (let chunk = space.pull(request, chunkLimit); 'next' in chunk; ) chunk = space.pull({ ...request, cursor: chunk.next }, chunkLimit);
  return reads.total;
}

// A batch steps its rows with their byte sizes in one statement, so each row is read once rather than once for its size and once for
// its values; requests read a few rows besides (head, history, scope).
test('a full download and a checksum of 10,000 rows each read each row once, and an incremental pull of 1,000 commits reads each commit once', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables, { checksum: spaceChecksum });
    fillRows(raw, 'note', 10_000, `'n' || printf('%05d', i), 't'`);
    expect(readToEnd(space, { cookie: null }, reads)).toBeLessThanOrEqual(10_000 + 20);
    const cookie = space.head();
    const plain = readToEnd(space, { cookie }, reads);
    expect(readToEnd(space, { cookie, checksum: '' }, reads) - plain).toBeLessThanOrEqual(10_000 + 5);
    // Each commit touches a row, read once more for its current values.
    fillCommits(raw, 1_000, `'[["note",{"id":"n' || printf('%05d', i) || '"}]]'`);
    expect(readToEnd(space, { cookie }, reads)).toBeLessThanOrEqual(2 * 1_000 + 20);
  }));

test('a full download of 20 rows of 1 MB reads the row each chunk sends, and the next one', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    fillRows(raw, 'note', 20, `'n' || printf('%05d', i), hex(zeroblob(524288))`);
    // A chunk of about 1 MB takes one row, reading 2, and then reads the next batch, 2 rows, before stopping: 4 rows besides about 8
    // fixed ones per chunk, against about 2 per row left when sizes were read before values.
    expect(readToEnd(space, { cookie: null }, reads)).toBeLessThanOrEqual(21 * 12);
  }));

test('incremental pull first chunk: rowsRead has upper bound with H commits after cookie', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    const cookie = space.head();
    // First commit modifies 3 large rows; a single chunk only fits one row.
    space.mutate((tx) => {
      for (const id of ['a', 'b', 'c']) tx.insert(note, { id, text: 'x'.repeat(20_000) });
    }, 0);
    fillCommits(raw, scale, departed);
    reads.reset();
    expect(space.pull({ cookie }, 10_000)).toHaveProperty('next');
    expectBounded(reads.total, `${scale} commits after cookie`);
  }));

// Device lists pending clients and earliest pending write: final chunk returns held writes since then.
for (const [label, request, held] of [
  ['no clients listed', {}, 0],
  ['lists c1 with earliest pending write 10 from end', { clients: ['c1'], earliest: { c1: scale - 9 } }, 10],
] satisfies [string, Partial<PullRequest>, number][])
  test(`N held writes after cookie (${label}): rowsRead has upper bound and response fits in chunkLimit`, () =>
    inSpace(({ raw, storage, reads }) => {
      const space = new Space(storage, tables);
      const cookie = space.head();
      fillCommits(raw, scale, `'[]'`, 'c1');
      fillRows(raw, '_syncline_held', scale, `'c1', i, 0, i, 'reason ' || hex(randomblob(40)), 0, '[]'`);
      const most = pullToEnd(space, cookie, reads, request);
      expect(most.last.held ?? []).toHaveLength(held);
      expect(most.chars, `response at most ${most.chars} chars`).toBeLessThanOrEqual(chunkLimit);
      expectBounded(most.reads, `${scale} held writes across ${most.requests} requests`);
    }));

test('listing held writes reads the writes a page returns, not every write held after its start', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    fillRows(raw, '_syncline_held', scale, `'c1', i, 0, i, 'reason', 0, '[]'`);
    reads.reset();
    expect(space.held()).toHaveLength(100);
    // Each write costs its index entry, its row, and the read of its one part; summing the sizes of every held write first read
    // 440,200 rows here.
    expect(reads.total).toBeLessThanOrEqual(3 * 100);
  }));

/** Database has H commits from client old. */
const withHistory = (body: (space: Space, reads: Reads) => void) =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    fillCommits(raw, scale, `'[]'`, 'old');
    reads.reset();
    body(space, reads);
  });

test('new client first push: rowsRead has upper bound with H existing commits from others', () =>
  withHistory((space, reads) => {
    space.push([{ client: 'new', id: 1, changes: [put('n1')] }], socketLimit);
    expectBounded(reads.total, `database has ${scale} commits`);
  }));

test('first push to space with no prior client writes: rowsRead has upper bound with H server commits', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    fillCommits(raw, scale, `'[]'`);
    reads.reset();
    space.push([{ client: 'new', id: 1, changes: [put('n1')] }], socketLimit);
    expectBounded(reads.total, `database has ${scale} commits`);
  }));

test('batch of writes with gap mutation IDs (all skipped): rowsRead has upper bound independent of batch and commit count', () =>
  withHistory((space, reads) => {
    // Mutation IDs starting at 2 without ID 1: all skipped.
    space.push(
      Array.from({ length: 200 }, (_, index) => ({ client: 'new', id: index + 2, changes: [put(`n${index}`)] })),
      socketLimit,
    );
    expectBounded(reads.total, `batch of 200 writes, ${scale} commits in database`);
  }));

test('catch-up on connect: one client per version after cookie reading in one chunk; extra rowsRead capped at ~3x commits (lmidsSince)', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    const cookie = space.head();
    // Near the most commits fitting in one chunk: reader counts 1 row per version.
    const count = readRows - 100;
    fillCommits(raw, count, `'[]'`);
    raw.sql.exec("UPDATE _syncline_commit SET client = 'c' || version WHERE version > 0");
    fillRows(raw, '_syncline_client', count, `'c' || i, 1`);
    reads.reset();
    const catchUp = space.catchUp(cookie, Number.POSITIVE_INFINITY, (poke) => poke);
    expect(Object.keys(catchUp?.lmids ?? {})).toHaveLength(count);
    expect(reads.total, `read ${reads.total} rows`).toBeLessThanOrEqual(readBound + 3 * count);
  }));

test('catch-up on connect: from readRows commits after cookie it reads none of them, as their 1 row each spends the chunk', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    const cookie = space.head();
    fillCommits(raw, readRows - 1, `'[]'`);
    const whole = (poke: Poke) => poke;
    expect(space.catchUp(cookie, Number.POSITIVE_INFINITY, whole)).toHaveProperty('cookie', space.head());
    fillCommits(raw, 1, `'[]'`);
    reads.reset();
    expect(space.catchUp(cookie, Number.POSITIVE_INFINITY, whole)).toBeUndefined();
    expect(reads.total, `read ${reads.total} rows`).toBeLessThanOrEqual(10);
    expect(space.pull({ cookie }, Number.POSITIVE_INFINITY), 'reading them stops short of the head').toHaveProperty('next');
  }));

test('final chunk returning lmids for device client list: rowsRead has upper bound with H commits in database', () =>
  withHistory((space, reads) => {
    const cookie = space.head();
    reads.reset();
    expect(space.pull({ cookie, clients: ['new'] }, chunkLimit)).toHaveProperty('cookie');
    expectBounded(reads.total, `database has ${scale} commits`);
  }));

// Expired retired tables are dropped by background upkeep (DROP statements do not increment rowsRead; asserts table remains).
test('opening space does not drop expired retired tables: open workload is independent of table size', () =>
  inSpace(({ raw, storage }) => {
    raw.sql.exec('CREATE TABLE archived (id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID');
    fillRows(raw, 'archived', scale, `'k' || i, hex(randomblob(100))`);
    raw.sql.exec('INSERT INTO _syncline_retired VALUES (?, ?)', 'archived', Date.now() - retiredGrace - 1000);
    new Space(storage, tables);
    expect(raw.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'archived'").toArray()).toHaveLength(1);
  }));

test('each log truncation step: with 10x step commits, rowsRead is at most 2x step (find floor then delete) and deleted commits within step', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables, { commitFloor: 1 });
    fillCommits(raw, 10 * truncateRows, `'[["note",{"id":"' || hex(randomblob(20)) || '"}]]'`);
    expect(space.commitsOverLimit()).toBe(true);
    const before = raw.sql.exec<{ count: number }>('SELECT count(*) AS count FROM _syncline_commit').one().count;
    reads.reset();
    expect(space.truncate()).toBe(true);
    expect(reads.total).toBeLessThanOrEqual(2 * truncateRows + 100);
    const after = raw.sql.exec<{ count: number }>('SELECT count(*) AS count FROM _syncline_commit').one().count;
    // Version 0 (empty database) deleted with the first tranche before any truncation.
    expect(before - after).toBe(truncateRows + 1);
    // Subsequent truncation step behaves the same.
    reads.reset();
    expect(space.truncate()).toBe(true);
    expect(reads.total).toBeLessThanOrEqual(2 * truncateRows + 100);
  }));

test('each log truncation step: with primary keys ~800 KB per version, deleted keys do not exceed truncateBytes', () =>
  inSpace(({ raw, storage }) => {
    const space = new Space(storage, tables, { commitFloor: 1 });
    fillCommits(raw, 100, `'[["note",{"id":"' || hex(randomblob(400000)) || '"}]]'`);
    const low = () => Number(raw.sql.exec('SELECT bytes FROM _syncline_low').toArray()[0]?.bytes ?? 0);
    expect(space.truncate()).toBe(true);
    const first = low();
    expect(first).toBeLessThanOrEqual(truncateBytes);
    expect(first).toBeGreaterThan(truncateBytes - 1_000_000);
    space.truncate();
    expect(low() - first).toBeLessThanOrEqual(truncateBytes);
  }));

test('deleting a single parent row: rowsRead has upper bound when child table has N unreferencing rows', () =>
  inSpace(({ raw, storage, reads }) => {
    const space = new Space(storage, tables);
    fillRows(raw, 'note', 2, `CASE i WHEN 1 THEN 'p' ELSE 'other' END, 't'`);
    fillRows(raw, 'tag', scale, `'t' || i, 'other'`);
    reads.reset();
    space.mutate((tx) => tx.delete(note, { id: 'p' }), 0);
    expect(raw.sql.exec("SELECT 1 FROM note WHERE id = 'p'").toArray()).toHaveLength(0);
    expectBounded(reads.total, `child table has ${scale} rows`);
  }));

/** K for large write: seeded scale capped by writeRows (>4x upper bound). */
const bigWrite = Math.min(scale, writeRows);

/** Inserts K rows in a single server write (limit is poke budget, 0 disables inline poke): reads measured from this write. */
const afterBigWrite = <T>(limit: number, body: (space: Space, cookie: ReturnType<Space['head']>, reads: Reads) => T) =>
  inSpace(({ storage, reads }) => {
    const space = new Space(storage, tables);
    const cookie = space.head();
    reads.reset();
    space.mutate((tx) => {
      for (let index = 0; index < bigWrite; index += 1) tx.insert(note, { id: `n${index}`, text: 't' });
    }, limit);
    return body(space, cookie, reads);
  });

for (const [label, limit] of [
  ['catch-up on connect (single WebSocket message)', socketLimit],
  ['HTTP pull chunk', 50_000],
] as const)
  test(`after single write modifying K rows, lagging device ${label}: rowsRead has upper bound`, () =>
    afterBigWrite(0, (space, cookie, reads) => {
      reads.reset();
      expect(space.pull({ cookie }, limit)).toHaveProperty('next');
      expectBounded(reads.total, `single write modified ${bigWrite} rows`);
    }));

test('single write modifying K rows: additional rowsRead to assemble poke has upper bound', async () => {
  const written = (limit: number) => afterBigWrite(limit, (_space, _cookie, reads) => reads.total);
  const extra = (await written(socketLimit)) - (await written(0));
  expectBounded(extra, `single write modified ${bigWrite} rows assembling poke`);
});
