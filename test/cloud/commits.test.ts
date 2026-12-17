import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Commits, type Entry } from '../../src/cloud/commits.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Op } from '../../src/protocol/messages.ts';
import { queryOf, scanOf } from '../../src/sqlite/storage.ts';
import { prepareInternalTables } from '../../src/tables/internal-tables.ts';
import { admin, createProject, project, subscribed, viewer } from '../support/test-cabinet.ts';
import { filled } from '../support/test-pull.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Multi-segment commit recording: writes segments to database when accumulated primary keys reach ~1 MB, then revises segments upon completion.
// Invariants: partial write failure leaves no database state; same-row entries across segments produce identical subscription patches;
// revised segments still remain within single-value limits.

/** Generates ~400-byte primary key so a few thousand rows fill a segment. */
const longId = (index: number) => `d${index}`.padStart(400, 'x');

test('multi-segment write failure rolls back completely, and chunk boundaries continue from count prior to failure', () => {
  const storage = cloudStorage();
  prepareInternalTables(storage);
  const commits = new Commits(queryOf(storage), scanOf(storage), { chunkRows: 3 });
  const boundaries = () =>
    storage.sql
      .exec('SELECT version FROM _syncline_boundary ORDER BY version')
      .toArray()
      .map((row) => Number(row.version));
  commits.record([['project', { id: 'a' }]]);
  expect(() =>
    storage.transactionSync(() => {
      const recording = commits.begin(null, null);
      for (let index = 0; index < 5; index += 1) recording.add(['project', { id: `x${index}` }]);
      throw new Error('Mid-write failure');
    }),
  ).toThrow('Mid-write failure');
  expect(commits.head().version).toBe(1);
  // Resumes count from 1 row prior to failure: 2 more rows reach threshold of 3, recording boundary at version 2 (ignoring aborted mid-write boundary).
  commits.record([
    ['project', { id: 'b' }],
    ['project', { id: 'c' }],
  ]);
  expect(boundaries()).toEqual([2]);
});

test('a shared space without chunkRows records a chunk boundary once 1,000 rows changed since the last', () => {
  const storage = cloudStorage(createProject);
  const space = new Space(storage, [project], { shared: { buckets: { all: { project: {} } } } });
  const write = (from: number, to: number) =>
    space.mutate((tx) => {
      for (let index = from; index < to; index += 1) tx.insert(project, { id: `p${index}`, status: 'draft' });
    });
  const boundaries = () =>
    storage.sql
      .exec('SELECT version FROM _syncline_boundary')
      .toArray()
      .map((row) => Number(row.version));
  write(0, 999);
  expect(boundaries()).toEqual([]);
  write(999, 1000);
  expect(boundaries()).toEqual([space.head().version]);
});

/** A commit log in fresh storage, and its stored segments after version 0: how many entries each holds and the client it records. */
function freshCommits() {
  const storage = cloudStorage();
  prepareInternalTables(storage);
  const segments = () =>
    storage.sql
      .exec('SELECT json_array_length(keys) AS entries, client FROM _syncline_commit WHERE version > 0 ORDER BY version')
      .toArray();
  return { commits: new Commits(queryOf(storage), scanOf(storage)), segments };
}

test('a segment takes every entry whose keys fit in 1,000,000 bytes, counting a separator for each; only the last records the client', () => {
  const { commits, segments } = freshCommits();
  // 253 bytes of JSON per entry: 2 bytes of brackets and 3,937 entries with a separator each come to exactly 1,000,000.
  const entry = (index: number): Entry => ['t', { id: String(index).padStart(238, '0') }];
  expect(JSON.stringify(entry(0))).toHaveLength(253);
  const recording = commits.begin('c1', 7);
  for (let index = 0; index < 2 * 3937 + 5; index += 1) recording.add(entry(index));
  recording.finish();
  expect(segments()).toEqual([
    { entries: 3937, client: null },
    { entries: 3937, client: null },
    { entries: 5, client: 'c1' },
  ]);
  expect(commits.lmid('c1')).toBe(7);
});

test('an entry past the segment limit alone gets a segment of its own, never one after an empty segment, which would read as unkeyed', () => {
  const { commits, segments } = freshCommits();
  // A row already in place may sit in a bucket of any size (bounded only when a write moves it in), so one entry can pass the limit.
  const recording = commits.begin(null, 0);
  recording.add(['t', { id: 'a' }, ['x'.repeat(1_000_000)]]);
  recording.add(['t', { id: 'b' }]);
  recording.finish();
  expect(segments()).toEqual([
    { entries: 1, client: null },
    { entries: 1, client: null },
  ]);
});

test('shared space multi-segment write where same row leaves public bucket then deletes: public subscriber receives deletion without unviewed drafts', () => {
  const buckets = { public: { project: { where: "status = 'published'" } }, all: { project: {} } };
  const space = new Space(cloudStorage(createProject), [project], { shared: { buckets, chunkRows: 3 } });
  space.mutate((tx) => tx.insert(project, { id: 'p1', status: 'published' }));
  const base = space.head();
  const before = { public: landedOf(space, viewer), admin: landedOf(space, admin) };
  space.mutate((tx) => {
    tx.update(project, { id: 'p1', status: 'draft' });
    for (let index = 0; index < 3000; index += 1) tx.insert(project, { id: longId(index), status: 'draft' });
    tx.delete(project, { id: 'p1' });
  });
  // Write splits across versions: first change (moved to draft) and deletion are recorded in different versions.
  expect(space.head().version - base.version).toBeGreaterThan(1);
  // Public subscriber receives only viewed p1 followed by del; admin subscriber receives all 3,001 items with p1 ending in del.
  expect(finalOps(opsSince(space, viewer, before.public))).toEqual({ p1: 'del' });
  const all = finalOps(opsSince(space, admin, before.admin));
  expect(Object.keys(all)).toHaveLength(3001);
  expect(all.p1).toBe('del');
});

test('shared space with many long-named rules: segment splitting reserves headroom for bucket additions so revised commits stay within size limit', () => {
  const name = (index: number) => `rule-${index}-${'x'.repeat(30)}`;
  const buckets = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [name(index), { project: {} }]));
  const space = new Space(cloudStorage(createProject), [project], { shared: { buckets, chunkRows: 100_000 } });
  const first = subscribed([name(0)]);
  const before = landedOf(space, first);
  space.mutate((tx) => {
    for (let index = 0; index < 2000; index += 1) tx.insert(project, { id: `p${index}`, status: 'draft' });
  });
  expect(opsSince(space, first, before)).toHaveLength(2000);
});

test('keyless commits still record version: empty table enters sync or bucket rules revise; server writes touching no synced rows record nothing', () => {
  const other = sqliteTable('other', { id: text().primaryKey() });
  const storage = cloudStorage(createProject, 'CREATE TABLE other (id TEXT PRIMARY KEY)');
  const before = new Space(storage, [project]).head().version;
  const entered = new Space(storage, [project, other]);
  expect(entered.head().version).toBe(before + 1);
  entered.mutate(() => undefined);
  expect(entered.head().version).toBe(before + 1);

  const shared = cloudStorage(createProject);
  const one = { a: { project: {} } };
  const start = new Space(shared, [project], { shared: { buckets: one } }).head().version;
  expect(new Space(shared, [project], { shared: { buckets: { ...one, b: { project: {} } } } }).head().version).toBe(start + 1);
});

type Request = Parameters<Space['pullShared']>[0];
type Subscribed = ReturnType<typeof subscribed>;

/** Aggregates final put or del operation per row: primary key id -> operation. */
const finalOps = (ops: Op[]) => Object.fromEntries(ops.flatMap((op) => ('key' in op ? [[String(op.key.id), op.op]] : [])));

/** Fetches all chunks until the final chunk, returning all patch ops and the landing request (cookie and landed subscription). */
function pullAll(space: Space, who: Subscribed, first: Request) {
  const ops: Op[] = [];
  for (let request = first; ; ) {
    const chunk = space.pullShared(request, who);
    if ('patch' in chunk) ops.push(...chunk.patch);
    if ('cookie' in chunk)
      return { ops, landed: { cookie: chunk.cookie, ...(chunk.landed === undefined ? {} : { landed: chunk.landed }) } };
    if (!('next' in chunk)) throw new Error('Expected incremental chunk without reset');
    request = { ...first, cursor: chunk.next };
  }
}

/** Fetches full pull to final chunk for subscription, returning request to resume landing. */
const landedOf = (space: Space, who: Subscribed) => pullAll(space, who, { cookie: null }).landed;

/** Fetches changes received for subscription starting from landed request. */
const opsSince = (space: Space, who: Subscribed, landed: Request) => pullAll(space, who, landed).ops;

test('multi-segment commit updates only modified segments during revision, skipping unchanged segments to save writes', () => {
  const updates = (storage: ReturnType<typeof cloudStorage>, write: () => void) => {
    let count = 0;
    const exec = storage.sql.exec;
    storage.sql.exec = (sql: string, ...bindings: unknown[]) => {
      if (sql.startsWith('UPDATE _syncline_commit')) count += 1;
      return exec(sql, ...bindings);
    };
    write();
    storage.sql.exec = exec;
    return count;
  };
  const inserts = (space: Space) =>
    space.mutate((tx) => {
      for (let index = 0; index < 5000; index += 1) tx.insert(project, { id: longId(index), status: 'draft' });
    });
  // 5,000 rows (~2 MB keys) split into 3 segments with 2 pre-written to storage. All match bucket: revised differs from initial (inserted without prior bucket).
  const changed = cloudStorage(createProject);
  const all = new Space(changed, [project], { shared: { buckets: { all: { project: {} } } } });
  expect(updates(changed, () => inserts(all))).toBe(2);
  // Matches no bucket: revised buckets remain empty, identical to pre-revision state.
  const unchanged = cloudStorage(createProject);
  const none = new Space(unchanged, [project], { shared: { buckets: { none: { project: { where: '0' } } } } });
  expect(updates(unchanged, () => inserts(none))).toBe(0);
});

test('compound primary keys are recorded in canonical order (sorted by column name) regardless of table definition order', () => {
  const { cloud } = filled();
  const [commit] = cloud.sql.exec('SELECT keys FROM _syncline_commit WHERE version = 1').toArray();
  expect(String(commit?.keys)).toContain('["set",{"index":0,"workbookId":"w1"}]');
});

test('lmidsSince returns latest mutation ID for clients committing after cookie, omitting clients with commits only prior to cookie', () => {
  const space = new Space(cloudStorage(createProject), [project]);
  const put = (id: string) => [{ op: 'put' as const, table: 'project', row: { id, status: 'draft' } }];
  space.push([
    { client: 'c1', id: 1, changes: put('a') },
    { client: 'c2', id: 1, changes: put('b') },
  ]);
  const cookie = space.head();
  space.push([
    { client: 'c1', id: 2, changes: put('c') },
    { client: 'c1', id: 3, changes: put('d') },
  ]);
  expect(space.catchUp(cookie, 1_000_000, (poke) => poke)).toMatchObject({ lmids: { c1: 3 } });
  expect(Object.keys(space.catchUp(cookie, 1_000_000, (poke) => poke)?.lmids ?? {})).toEqual(['c1']);
});

test('device write split across multi-segment commit confirms client when catching up from prior cookie; server writes omit client', () => {
  const space = new Space(cloudStorage(createProject), [project]);
  const cookie = space.head();
  const changes = Array.from({ length: 3000 }, (_, index) => ({
    op: 'put' as const,
    table: 'project',
    row: { id: longId(index), status: 'draft' },
  }));
  space.push([{ client: 'c1', id: 1, changes }]);
  expect(space.head().version - cookie.version).toBeGreaterThan(1);
  space.mutate((tx) => tx.insert(project, { id: 'server', status: 'draft' }));
  expect(space.catchUp(cookie, Number.POSITIVE_INFINITY, (poke) => poke)?.lmids).toEqual({ c1: 1 });
});
