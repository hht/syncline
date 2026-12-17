import { expect, test, vi } from 'vitest';
import { BucketRows } from '../../src/cloud/bucket-rows.ts';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { decodePosition } from '../../src/cloud/position.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk } from '../../src/protocol/messages.ts';
import { admin, cabinet, doc, landedRequest, project, pullAll, rules, schema, viewer } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Where a shared space pull starts and what its first chunk spends: the round an incremental pull runs first, counting bucket rows for
// progress, and the reset a request off history gets.

test('an incremental pull from a cookie before the latest chunk boundary runs its first round to that boundary, as a full pull would, scanning no added buckets when none were added', () => {
  const { space, publish } = cabinet();
  publish('p1');
  const landed = landedRequest(pullAll(space, admin, { cookie: null }));
  // 2 rows at version 1 and 4 at version 2 place the boundary at version 2, and version 3 adds 2 rows past it.
  publish('p2');
  publish('p3');
  const first = space.pullShared(landed, admin, 1) as Chunk;
  expect(decodePosition(first.next)?.round).toMatchObject({ from: { version: 1 }, to: { version: 2 } });
  // The subscription added no bucket, so the cursor carries no scan of added buckets.
  expect(decodePosition(first.next)).not.toHaveProperty('added');
});

test('a full pull sums the row counts of its buckets once, on its first chunk, and an incremental pull never does', () => {
  const { space, publish } = cabinet();
  publish('p1');
  publish('p2');
  const total = vi.spyOn(BucketRows.prototype, 'total');
  const full = pullAll(space, admin, { cookie: null }, 1);
  publish('p3');
  publish('p4');
  const incremental = pullAll(space, admin, landedRequest(full), 1);
  // Chunks after the first: the resumed chunks of the full pull, and every chunk of the incremental one.
  expect(Math.min(full.length, incremental.length)).toBeGreaterThan(2);
  expect(total).toHaveBeenCalledTimes(1);
  total.mockRestore();
});

test('the row lookups summing bucket counts on the first chunk of a full pull count against readRows', () => {
  const space = new Space(cloudStorage(...schema), [project, doc], { shared: { buckets: { all: { project: {}, doc: {} } } } });
  space.mutate((tx) => {
    for (let n = 0; n < 98; n += 1) tx.insert(doc, { id: String(n), exposure: 'public' });
  });
  // Two writes, as a shared space write modifies at most sharedWriteRows rows.
  for (const half of [0, 10_000])
    space.mutate((tx) => {
      for (let n = half; n < half + 10_000; n += 1) tx.insert(project, { id: String(n).padStart(5, '0'), status: 'published' });
    });
  for (let steps = 0; space.bucketRows?.step(); steps += 1) if (steps > 1000) throw new Error('Counting did not complete');
  const chunk = space.pullShared({ cookie: null }, admin, Number.POSITIVE_INFINITY) as Chunk;
  // A scanned row costs 1 row read, fetched 100 at a time, and the count costs one lookup per table: the 98 docs and 199 batches of
  // projects come to 2 + 98 + 199 * 100 = 20,000 = readRows, so the 199th batch is read but not sent.
  expect(chunk.progress).toEqual({ downloaded: 98 + 19_800, total: 20_098 });
  expect(chunk.patch).toHaveLength(1 + 98 + 19_800);
});

test('a request from a cookie off history, or with an unrecognized cursor, gets a reset and reports cookie.reset with its version', () => {
  const events: SynclineEvent[] = [];
  const space = new Space(cloudStorage(...schema), [project, doc], { shared: { buckets: rules }, events: (event) => events.push(event) });
  space.mutate((tx) => tx.insert(project, { id: 'p1', status: 'published' }));
  const head = space.head();
  const forked = { version: head.version, nonce: head.nonce + 1 };
  expect(space.pullShared({ cookie: forked }, viewer)).toMatchObject({ base: forked, reset: true });
  expect(space.pullShared({ cookie: null, cursor: 'unrecognized' }, viewer)).toMatchObject({ base: null, reset: true });
  expect(events.filter(({ type }) => type === 'cookie.reset')).toEqual([
    { type: 'cookie.reset', version: head.version },
    { type: 'cookie.reset', version: 0 },
  ]);
});
