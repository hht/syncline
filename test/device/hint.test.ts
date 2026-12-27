import { expect, test } from 'vitest';
import { noticeFor } from '../../src/cloud/broadcast.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk, Poke, Reset } from '../../src/protocol/messages.ts';
import type { PullRequest } from '../../src/protocol/pull-url.ts';
import { project, pullOne, pullRest, schema, viewer } from '../support/test-cabinet.ts';
import { Device } from '../support/test-device.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';
import { landedThenHinted, setup } from './test-shared-mirror.ts';

// How to pull after receiving a hint (a notification carrying only version without changes): caches behind the entry point store
// by URL, next request from devices at the same version lands on the same URL.

// Hint is version 3, cache has the final chunk of version 2 pulled by another device within 5 seconds: the first pull includes
// the hinted version as a lower bound, forming a new cache key (@see model/Shared.tla Outgoing)
test('first pull after hint carries hinted version as lower bound: reaches head in one pull even when cache has stale chunk', async () => {
  const space = new Space(cloudStorage(...schema), [project], {
    shared: { buckets: { public: { project: { where: "status = 'published'" } } }, chunkRows: 100 },
  });
  const cabinet = new Device(deviceStorage(...schema), []).shared('cabinet', [project]);
  const publish = (id: string) => space.mutate((tx) => tx.upsert(project, { id, status: 'published' }), 0);
  /** Pulls chunk by chunk according to device requests until caught up; serve decides what each request receives (simulating CDN), returns emitted requests. */
  const pullRest = async (serve: (request: PullRequest) => Poke | Chunk | Reset) => {
    const requests: PullRequest[] = [];
    do {
      const request = cabinet.pullRequest();
      requests.push(request);
      await cabinet.receive(serve(request));
    } while ((cabinet.staging() || cabinet.behind()) && requests.length < 10);
    return requests;
  };
  const live = (request: PullRequest) => space.pullShared(request, viewer);
  publish('p1');
  await pullRest(live);
  // Position held by the device: next request from all devices at the same version lands on the same URL
  const url = cabinet.pullRequest();
  // After version 2 commits, another device pulls the same URL following a hint, caching the final chunk of version 2
  publish('p2');
  const stale = space.pullShared(url, viewer);
  // Within 5 seconds version 3 commits, and the hint (version 3) arrives at the device
  publish('p3');
  await cabinet.notified({ hint: space.head(), sub: viewer.sub }, false);
  const requests = await pullRest((request) => (JSON.stringify(request) === JSON.stringify(url) ? stale : live(request)));
  expect(
    requests,
    `device sent ${requests.length} requests:\n${requests.map((request) => JSON.stringify(request)).join('\n')}`,
  ).toHaveLength(1);
});

test('a hinted target the device reached stays, as Receive in model/Shared.tla drops it only for another incarnation: after a reset, the full pull carries it as lower bound', async () => {
  const { space, cabinet } = await landedThenHinted();
  await pullRest(cabinet, space);
  expect([cabinet.cookie(), cabinet.behind()]).toEqual([space.head(), false]);
  expect(await cabinet.receive({ base: space.head(), reset: true })).toBe(true);
  expect(cabinet.pullRequest()).toEqual({ cookie: null, atLeast: 2, incarnation: space.round(0).incarnation });
});

test('spoofed hint naming a version the cloud reaches later: the real hint for that version, heard while the pull below the lower bound is in flight, is kept and pulled', async () => {
  const { space, cabinet, publish } = setup();
  publish('p1');
  await pullRest(cabinet, space);
  const incarnation = space.round(0).incarnation;
  await cabinet.notified({ hint: { version: 3, nonce: 999 }, incarnation }, false);
  const request = cabinet.pullRequest();
  expect(request).toMatchObject({ atLeast: 3 });
  publish('p2');
  const answer = pullOne(space, request);
  publish('p3');
  await cabinet.notified({ hint: space.head(), incarnation }, true);
  expect(await cabinet.receive(answer)).toBe(true);
  expect(cabinet.cookie()?.version).toBe(2);
  // The real version 3 has another nonce than the spoofed one, so it replaces the target the below-floor answer then keeps
  expect(cabinet.behind()).toBe(true);
  await pullRest(cabinet, space);
  expect(cabinet.cookie()).toEqual(space.head());
});

test('a poke starting before the version a pull reached applies, bringing only what the device lacks up to its version', async () => {
  const { space, cabinet, publish, projects } = setup();
  publish('p1');
  publish('p2');
  const base = space.head();
  await pullRest(cabinet, space);
  publish('p1', 'draft');
  publish('p3');
  await pullRest(cabinet, space);
  // The shard last told the connection of base, so what the pull brought since comes again
  publish('p2', 'draft');
  publish('p4');
  const poke = noticeFor(space.round(64_000, base), viewer) as Poke;
  expect(poke.base?.version).toBeLessThan(cabinet.cookie()?.version ?? 0);
  await cabinet.notified(poke, false);
  expect([cabinet.cookie(), cabinet.behind()]).toEqual([space.head(), false]);
  expect(projects().map(({ id }) => id)).toEqual(['p3', 'p4']);
});

test('a poke of another incarnation starting before the local version, or one ending at or before it, applies nothing', async () => {
  const { space, cabinet, publish, projects } = setup();
  publish('p1');
  const base = space.head();
  publish('p2', 'draft');
  const earlier = noticeFor(space.round(64_000, base), viewer) as Poke;
  publish('p3');
  await pullRest(cabinet, space);
  const local = cabinet.cookie();
  await cabinet.notified({ ...earlier, patch: [{ op: 'del', table: 'project', key: { id: 'p3' } }] }, false);
  expect(cabinet.behind()).toBe(false);
  publish('p4');
  const poke = noticeFor(space.round(64_000, base), viewer) as Poke;
  await cabinet.notified({ ...poke, incarnation: (poke.incarnation ?? 0) + 1 }, false);
  expect([cabinet.cookie(), cabinet.behind()]).toEqual([local, true]);
  expect(projects().map(({ id }) => id)).toEqual(['p1', 'p3']);
});
