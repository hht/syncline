import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk, Op, Poke, Reset } from '../../src/protocol/messages.ts';
import type { PullRequest } from '../../src/protocol/pull-url.ts';
import { opChars } from '../../src/protocol/size.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// How a pull is cut into chunks: cutting changes only where the ops are cut, never which ops are sent or their order, and a chunk takes
// no step sending anything once its characters reach the limit, except its first, drops included; a chunk also ends where a round starts.

const tableOf = (name: string) => sqliteTable(name, { id: text().primaryKey(), n: text() });
const createOf = (name: string) => `CREATE TABLE "${name}" (id TEXT PRIMARY KEY, n TEXT)`;
const a = tableOf('a');
const c = tableOf('c');
const tables = [a, tableOf('b'), c, tableOf('d')];

type Pull = (cursor: string | undefined, limit: number) => Poke | Chunk | Reset;

/** The patches of the chunks a pull is cut into under `limit` op characters, until its final chunk. */
function chunksOf(pull: Pull, limit: number) {
  const patches: Op[][] = [];
  let cursor: string | undefined;
  for (let step = 0; step < 100; step += 1) {
    const chunk = pull(cursor, limit);
    if ('reset' in chunk) throw new Error('the pull reset');
    patches.push(chunk.patch);
    // A shared space's final chunk carries a cursor too, from which a device resumes if a later chunk overtakes it.
    if (!('next' in chunk) || 'cookie' in chunk) return patches;
    cursor = chunk.next;
  }
  throw new Error('the pull never ended');
}

const charsOf = (ops: Op[]) => ops.reduce((total, op) => total + opChars(op), 0);

/**
 * Where each step of a chunk starts: a step sends a row, with the drop of its table or range before its first row, or the drop of a table
 * holding no row; the ops given before the steps (the clear op of a full pull) join the first.
 */
function stepStarts(ops: Op[]) {
  const starts: number[] = [];
  for (const [index, op] of ops.entries()) {
    const after = ops[index - 1];
    const joined = after?.op === 'drop' && op.op === 'put' && after.table === op.table;
    if (op.op !== 'clear' && !joined) starts.push(index);
  }
  return starts;
}

/** Pulls under every limit that a prefix of the uncut ops reaches or just passes, asserting the laws above. */
function expectCutOnlyByLimit(pull: Pull, uncut: Op[]) {
  const reached = uncut.map((_, index) => charsOf(uncut.slice(0, index + 1)));
  for (const limit of new Set([1, ...reached, ...reached.map((chars) => chars + 1)])) {
    const patches = chunksOf(pull, limit);
    expect(patches.flat(), `limit ${limit}`).toEqual(uncut);
    for (const ops of patches.slice(0, -1)) {
      for (const start of stepStarts(ops).slice(1))
        expect(charsOf(ops.slice(0, start)), `limit ${limit}: ${JSON.stringify(ops)}`).toBeLessThan(limit);
    }
  }
}

/** A space over a alone, holding a1, a2, and a3. */
function holdingA(storage: ReturnType<typeof cloudStorage>) {
  const space = new Space(storage, [a]);
  space.mutate((tx) => {
    for (const id of ['a1', 'a2', 'a3']) tx.insert(a, { id, n: 'x' });
  });
  return space;
}

const put = (table: string, id: string, n = 'x'): Op => ({ op: 'put', table, key: { id }, row: { id, n } });

test('a full pull cut anywhere sends the same ops in the same order, each chunk stopping at the limit, the clear op counted', () => {
  const space = new Space(cloudStorage(...['a', 'b', 'c', 'd'].map(createOf)), tables);
  space.mutate((tx) => {
    for (const id of ['a1', 'a2', 'a3']) tx.insert(a, { id, n: 'x' });
    tx.insert(c, { id: 'c1', n: 'x' });
  });
  const pull: Pull = (cursor, limit) => space.pull({ cookie: null, ...(cursor === undefined ? {} : { cursor }) }, limit);
  const [uncut] = chunksOf(pull, 1_000_000);
  expect(uncut).toEqual([{ op: 'clear' }, put('a', 'a1'), put('a', 'a2'), put('a', 'a3'), put('c', 'c1')]);
  expectCutOnlyByLimit(pull, uncut ?? []);
});

test('an incremental pull of entering tables and requested ranges cut anywhere sends the same drops and rows in table order', () => {
  const storage = cloudStorage(...['a', 'b', 'c', 'd'].map(createOf));
  const before = holdingA(storage);
  const cookie = before.head();
  storage.sql.exec("INSERT INTO b VALUES ('b1', 'x'), ('b2', 'x')");
  storage.sql.exec("INSERT INTO c VALUES ('c1', 'x')");
  // b, c, and d (empty) enter sync on deploy; a device holding a asks for a range of it again.
  const space = new Space(storage, tables);
  const request: PullRequest = { cookie, ranges: [{ table: 'a', after: { id: 'a1' } }] };
  const pull: Pull = (cursor, limit) => space.pull({ ...request, ...(cursor === undefined ? {} : { cursor }) }, limit);
  const [uncut] = chunksOf(pull, 1_000_000);
  expect(uncut).toEqual([
    { op: 'drop', table: 'a', range: { key: ['id'], after: { id: 'a1' } } },
    put('a', 'a2'),
    put('a', 'a3'),
    { op: 'drop', table: 'b' },
    put('b', 'b1'),
    put('b', 'b2'),
    { op: 'drop', table: 'c' },
    put('c', 'c1'),
    { op: 'drop', table: 'd' },
  ]);
  expectCutOnlyByLimit(pull, uncut ?? []);
});

test('a table entering sync while a pull chases the head is scanned in a round of its own, whatever its name sorts before', () => {
  const upper = tableOf('Alpha');
  const storage = cloudStorage(createOf('a'), createOf('Alpha'));
  const before = holdingA(storage);
  const first = before.pull({ cookie: null }, 1);
  if (!('next' in first)) throw new Error('the first chunk should pause');
  storage.sql.exec("INSERT INTO Alpha VALUES ('A1', 'x')");
  const space = new Space(storage, [a, upper]);
  const { next } = first;
  const ops = chunksOf((cursor, limit) => space.pull({ cookie: null, cursor: cursor ?? next }, limit), 1_000_000).flat();
  expect(ops).toEqual([put('a', 'a2'), put('a', 'a3'), { op: 'drop', table: 'Alpha' }, put('Alpha', 'A1')]);
});

test('a shared space sends a row once per chunk, however many subscribed buckets hold it', () => {
  const storage = cloudStorage(createOf('a'));
  const space = new Space(storage, [a], { shared: { buckets: { one: { a: {} }, two: { a: {} } }, chunkRows: 1 } });
  space.mutate((tx) => tx.insert(a, { id: 'a1', n: 'x' }));
  const chunk = space.pullShared({ cookie: null }, subscribed(['one'], ['two']));
  if ('reset' in chunk) throw new Error('the pull reset');
  expect(chunk.patch).toEqual([{ op: 'clear' }, put('a', 'a1')]);
});

/** A shared space over a, and b once deployed, whose buckets low and high hold the rows whose n says so. */
function sharedDeploy() {
  const storage = cloudStorage(createOf('a'), createOf('b'));
  const rulesOf = (names: string[]) =>
    Object.fromEntries(
      ['low', 'high'].map((level) => [level, Object.fromEntries(names.map((name) => [name, { where: `n = '${level}'` }]))]),
    );
  const before = new Space(storage, [a], { shared: { buckets: rulesOf(['a']), chunkRows: 1 } });
  before.mutate((tx) => {
    tx.insert(a, { id: 'a1', n: 'low' });
    tx.insert(a, { id: 'a2', n: 'high' });
  });
  const landedOf = (who: ReturnType<typeof subscribed>) => {
    const final = before.pullShared({ cookie: null }, who);
    if (!('cookie' in final)) throw new Error('the pull should end in one chunk');
    return { cookie: final.cookie, ...(final.landed === undefined ? {} : { landed: final.landed }) };
  };
  const landed = { low: landedOf(subscribed(['low'])), both: landedOf(subscribed(['low'], ['high'])) };
  storage.sql.exec("INSERT INTO b VALUES ('b1', 'low'), ('b2', 'high')");
  const b = tableOf('b');
  const space = new Space(storage, [a, b], { shared: { buckets: rulesOf(['a', 'b']), chunkRows: 1 } });
  // A write after the deploy moves the watermark past it, so the first round scans b.
  space.mutate((tx) => tx.insert(a, { id: 'a3', n: 'low' }));
  const pullOf =
    (request: PullRequest): Pull =>
    (cursor, limit) =>
      space.pullShared({ ...request, ...(cursor === undefined ? {} : { cursor }) }, subscribed(['low'], ['high']), limit);
  return { landed, pullOf };
}

test('a shared incremental pull of an entering table cut anywhere drops it once and sends its rows bucket by bucket', () => {
  const { landed, pullOf } = sharedDeploy();
  const pull = pullOf(landed.both);
  const uncut = chunksOf(pull, 1_000_000).flat();
  expect(uncut).toEqual([{ op: 'drop', table: 'b' }, put('b', 'b2', 'high'), put('b', 'b1', 'low'), put('a', 'a3', 'low')]);
  expectCutOnlyByLimit(pull, uncut);
});

test('a shared incremental pull adding a bucket sends its rows of tables in sync without drops, and entering tables in full', () => {
  const { landed, pullOf } = sharedDeploy();
  const pull = pullOf(landed.low);
  const uncut = chunksOf(pull, 1_000_000).flat();
  expect(uncut).toEqual([
    put('a', 'a2', 'high'),
    { op: 'drop', table: 'b' },
    put('b', 'b2', 'high'),
    put('b', 'b1', 'low'),
    put('a', 'a3', 'low'),
  ]);
  expectCutOnlyByLimit(pull, uncut);
});

// A table a newly added bucket covers no row of is not scanned at all: scanning it would only pause the pull, cutting a chunk that could
// have been the last.
test('a shared incremental pull adding a bucket ends in the chunk sending its last row, past tables the bucket holds nothing of', () => {
  const [u, w] = [tableOf('u'), tableOf('w')];
  const storage = cloudStorage(createOf('u'), createOf('w'));
  const space = new Space(storage, [u, w], { shared: { buckets: { kept: { w: {} }, added: { u: {} } }, chunkRows: 1 } });
  space.mutate((tx) => {
    tx.insert(u, { id: 'u1', n: 'x' });
    tx.insert(w, { id: 'w1', n: 'x' });
  });
  const landed = space.pullShared({ cookie: null }, subscribed(['kept']));
  if (!('cookie' in landed)) throw new Error('the first pull should end in one chunk');
  const request = { cookie: landed.cookie, ...(landed.landed === undefined ? {} : { landed: landed.landed }) };
  const chunk = space.pullShared(request, subscribed(['kept'], ['added']), 1);
  expect(['cookie' in chunk, 'patch' in chunk && chunk.patch]).toEqual([true, [put('u', 'u1')]]);
});

// The rows of added buckets go out in the first round only: a later round, opened by a table entering sync while the pull chases the
// head, would read and send them again.
test('a shared incremental pull adding a bucket sends its rows once, though a table entering sync meanwhile opens another round', () => {
  const [u, w, t] = [tableOf('u'), tableOf('w'), tableOf('t')];
  const storage = cloudStorage(createOf('u'), createOf('w'), createOf('t'));
  const rules = (tables: Record<string, object>) => ({ shared: { buckets: { kept: tables, added: { u: {} } }, chunkRows: 1 } });
  const before = new Space(storage, [u, w], rules({ w: {} }));
  before.mutate((tx) => {
    for (const id of ['u1', 'u2']) tx.insert(u, { id, n: 'x' });
    tx.insert(w, { id: 'w1', n: 'x' });
  });
  const landed = before.pullShared({ cookie: null }, subscribed(['kept']));
  if (!('cookie' in landed)) throw new Error('the first pull should end in one chunk');
  const request = { cookie: landed.cookie, ...(landed.landed === undefined ? {} : { landed: landed.landed }) };
  const both = subscribed(['kept'], ['added']);
  const first = before.pullShared(request, both, 1);
  if (!('next' in first)) throw new Error('the pull should be cut');
  storage.sql.exec("INSERT INTO t VALUES ('t1', 'x')");
  const after = new Space(storage, [u, w, t], rules({ w: {}, t: {} }));
  after.mutate((tx) => tx.insert(w, { id: 'w2', n: 'x' }));
  const { next } = first;
  const patches = [first.patch, ...chunksOf((cursor, limit) => after.pullShared({ ...request, cursor: cursor ?? next }, both, limit), 1)];
  expect(patches.flat().filter((op) => op.op === 'put' && op.table === 'u')).toEqual([put('u', 'u1'), put('u', 'u2')]);
});

/** Writes row `id` of `a` `times` times over, each a commit of its own; the last value is `v${times - 1}` padded to `length` characters. */
const rewrite = (space: Space, id: string, times: number, length = 1) => {
  for (let n = 0; n < times; n += 1) space.mutate((tx) => tx.upsert(a, { id, n: `v${n}`.padEnd(length, 'x') }));
};

test('a row as large as a chunk, rewritten again and again, is sent once, and a device behind it reaches the head though each chunk finds it rewritten', () => {
  const buckets = { all: { a: {} } };
  for (const shared of [undefined, { buckets }]) {
    const space = new Space(cloudStorage(createOf('a')), [a], shared ? { shared } : {});
    const base = space.head();
    const pull: Pull = (cursor, limit) => {
      const request = { cookie: base, landed: btoa('["[\\"all\\"]"]').replace(/=+$/, ''), ...(cursor !== undefined && { cursor }) };
      const chunk = shared ? space.pullShared(request as PullRequest, subscribed(['all']), limit) : space.pull(request, limit);
      rewrite(space, 'hot', 1, 100);
      return chunk;
    };
    rewrite(space, 'hot', 5, 100);
    expect(chunksOf(pull, 100).map((ops) => ops.map(({ op }) => op))).toEqual([['put']]);
  }
});

test('a full chunk goes on past changes sending nothing new, and stops before a row or a drop it has yet to send', () => {
  const space = holdingA(cloudStorage(createOf('a')));
  const base = space.head();
  rewrite(space, 'a1', 3);
  space.push([{ client: 'c', id: 1, changes: [{ op: 'put', table: 'gone', row: { id: 'x' } }] }]);
  rewrite(space, 'a1', 2);
  rewrite(space, 'a2', 2);
  rewrite(space, 'a1', 1);
  const pull: Pull = (cursor, limit) => space.pull({ cookie: base, ...(cursor !== undefined && { cursor }) }, limit);
  expect(chunksOf(pull, 1)).toEqual([[put('a', 'a1', 'v0')], [put('a', 'a2', 'v1')], [put('a', 'a1', 'v0')]]);
});
