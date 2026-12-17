import { expect, test } from 'vitest';
import { streamAnswers } from '../../src/cloud/limits.ts';
import { rustLimits } from '../support/test-rust.ts';
import { syncing } from './test-connection.ts';

// Tokens before connecting: a pull's first request carries the attempt's token; each later request, and the WebSocket once a request used
// it, asks a fresh one, so a long download does not outlive its token.

/** Lets the device work until it opens a socket or stops asking. */
async function settled({ driver, settle }: ReturnType<typeof syncing>) {
  for (let step = 0; step < 20 && driver.sockets.length === 0; step += 1) await settle();
}

test('a pull before connecting carries the attempt token on its first request only: each later request and the socket ask a fresh one', async () => {
  // Past one stream's answers, so the pull takes two requests
  const syncs = syncing(streamAnswers + 5, undefined);
  syncs.connection.start();
  await settled(syncs);
  expect(syncs.driver.carried).toEqual(['pull t1', 'pull t2', 'socket t3']);
  expect(syncs.device.private.cookie()).toEqual(syncs.space.head());
  syncs.connection.stop();
});

test('an attempt that sends no request connects with its own token, asking one', async () => {
  const syncs = syncing(0, undefined);
  syncs.connection.start();
  await settled(syncs);
  expect(syncs.driver.carried).toEqual(['pull t1', 'socket t2']);
  await syncs.close(1006);
  await syncs.fire();
  expect([syncs.driver.carried.at(-1), syncs.driver.tokens]).toEqual(['socket t3', 3]);
  syncs.connection.stop();
});

/** Token requests answering `t1` and `t3` on, and the second as `second` does. */
const askedSecond = (second: () => Promise<string>) => async (n: number) => (n === 2 ? await second() : `t${n}`);

test.for([
  // The retry pulls the rest, so it connects with a fresh token too
  { asked: 'a later request', rows: streamAnswers + 5, connects: 'socket t4' },
  { asked: 'the socket', rows: 0, connects: 'socket t3' },
])('a token for $asked that fails fails the attempt, which retries at the first delay as a chunk landed', async ({ rows, connects }) => {
  const syncs = syncing(
    rows,
    undefined,
    askedSecond(() => Promise.reject(new Error('signed out'))),
  );
  syncs.connection.start();
  await settled(syncs);
  expect(syncs.connection.status()).toMatchObject({ connected: false, downloadError: new Error('signed out') });
  expect([syncs.driver.carried, syncs.driver.delays]).toEqual([['pull t1'], [rustLimits().baseDelay / 2]]);
  await syncs.fire();
  await settled(syncs);
  expect(syncs.driver.carried.at(-1)).toBe(connects);
  syncs.connection.stop();
});

test('a token for the socket that never answers times out as any token request, and stop() drops it', async () => {
  const syncs = syncing(
    0,
    undefined,
    askedSecond(() => new Promise(() => undefined)),
  );
  syncs.connection.start();
  await settled(syncs);
  await syncs.expire();
  expect(syncs.connection.status().downloadError).toEqual(new Error(`token request timed out (${rustLimits().receiveTimeout / 1000}s)`));
  expect([syncs.driver.carried, syncs.driver.delays]).toEqual([['pull t1'], [rustLimits().baseDelay / 2]]);
  syncs.connection.stop();

  const { promise, resolve } = Promise.withResolvers<string>();
  const stopped = syncing(
    0,
    undefined,
    askedSecond(() => promise),
  );
  stopped.connection.start();
  await settled(stopped);
  stopped.connection.stop();
  resolve('late');
  await settled(stopped);
  expect(stopped.driver.carried).toEqual(['pull t1']);
});
