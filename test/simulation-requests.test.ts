import { expect, test } from 'vitest';
import { pullURL } from '../src/protocol/pull-url.ts';
import { Network } from './support/test-network.ts';
import { Requests } from './support/test-requests.ts';
import { SharedCloud, subscriptionOf } from './support/test-shared-cloud.ts';

// The simulation's pull responses end as the cloud's do when a pull answered from an open response fails: a shared space's entry
// Worker ends the stream between answers and the device sends that pull itself; a private space's stream breaks.

const watch = { trace: undefined, seams: undefined };
const chunk = JSON.stringify({ base: null, next: 'n1', patch: [] });

/** What the device reads after the first answer of a response whose next answer fails with 409, or `hung` if nothing comes. */
async function afterFailure(body: string | undefined) {
  let status = 200;
  // The last item: the picker keeps an open response going rather than ending it
  const requests = new Requests(
    (items) => items.at(-1),
    () => ({ status, body: status === 200 ? chunk : 'gone' }),
    watch,
  );
  const response = requests.fetch(0, 'https://sync.test/space?v=6', {
    headers: { Authorization: 'Bearer t' },
    ...(body === undefined ? {} : { body }),
  });
  requests.respond();
  requests.arrive();
  const reader = (await response).body?.getReader();
  await reader?.read();
  status = 409;
  requests.respond();
  requests.arrive();
  const hung = new Promise((resolve) => setTimeout(() => resolve('hung'), 1000));
  return Promise.race([
    reader?.read().then(
      ({ done }) => (done ? 'ended' : 'answered'),
      () => 'broken',
    ),
    hung,
  ]);
}

test('a shared response whose next answer fails ends between answers', async () => {
  expect(await afterFailure(undefined)).toBe('ended');
});

test('a private response whose next answer fails breaks', async () => {
  expect(await afterFailure(JSON.stringify({ cookie: null }))).toBe('broken');
});

test("a shared response goes on under the subscription its first answer was computed with, as the entry Worker keeps its token's", () => {
  let cloud: SharedCloud | undefined;
  const network = new Network(
    (items) => items[0],
    () => (cloud as SharedCloud).endpoint,
  );
  cloud = new SharedCloud(network, () => 0.9, ['admin']);
  const url = new URL(pullURL('https://sync.test/shared/0', { cookie: null }));
  const started = {};
  const sub = (text: string) => (JSON.parse(text) as { sub: string }).sub;
  const first = sub(cloud.endpoint.pull(url, undefined, started));
  cloud.subscriptions[0] = 'teamA';
  expect([sub(cloud.endpoint.pull(url, undefined, started)), sub(cloud.endpoint.pull(url, undefined, {}))]).toEqual([
    first,
    subscriptionOf('teamA').sub,
  ]);
  expect(first).toBe(subscriptionOf('admin').sub);
});
