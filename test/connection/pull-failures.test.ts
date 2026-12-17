import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { AccountMismatchError } from '../../src/expo/errors.ts';
import { receiveTimeout } from '../../src/expo/shell.ts';
import { pullNeeded, tooManyConnections } from '../../src/protocol/messages.ts';
import { protocolVersion } from '../../src/protocol/version.ts';
import { type ConnectionOptions, Device, type Mirror } from '../support/test-device.ts';
import { flush } from '../support/test-drive.ts';
import { captureReported } from '../support/test-errors.ts';
import { droppedResponse, framedResponse, garbled } from '../support/test-requests.ts';
import { rustLimits } from '../support/test-rust.ts';
import { write } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';
import { Connection } from '../support/test-sync.ts';
import { type Respond, syncing } from './test-connection.ts';

// Failed HTTP pulls: an unusable response records a download error and retries with backoff.

const note = sqliteTable('note', { id: text().primaryKey() });
const tables = [note];
const url = 'https://sync.test/space';

/**
 * Starts a connection that falls back to HTTP pull (WebSocket connection fails), awaiting initial pull completion.
 * Timers record reconnect backoff only, ignoring receiveTimeout.
 */
async function pulled(
  fetch: NonNullable<ConnectionOptions['fetch']>,
  schedule: NonNullable<ConnectionOptions['schedule']>,
  space: (device: Device) => Mirror = (device) => device.private,
) {
  const device = new Device(deviceStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), tables);
  const connection = new Connection(space(device), { url, token: async () => 'valid', socket: () => ({}) as WebSocket, fetch, schedule });
  connection.start();
  for (let step = 0; step < 10; step += 1) await flush();
  return connection;
}

/** Asserts one backoff timer is waiting, then runs it and asserts the pull goes out again. */
async function retried(timers: (() => void)[], fetched: string[]) {
  expect(timers).toHaveLength(1);
  timers[0]?.();
  for (let step = 0; step < 10; step += 1) await flush();
  expect(fetched).toHaveLength(2);
}

test('mismatched cookie from HTTP pull records download error and retries with backoff instead of immediately', async () => {
  const fetched: string[] = [];
  const timers: (() => void)[] = [];
  const unrelated = JSON.stringify({ base: { version: 9, nonce: 9 }, cookie: { version: 10, nonce: 1 }, lmids: {}, patch: [] });
  const connection = await pulled(
    async (url) => {
      fetched.push(url);
      return framedResponse(unrelated);
    },
    (run, delay) => {
      if (delay !== receiveTimeout) timers.push(run);
      return () => undefined;
    },
  );
  expect(fetched).toHaveLength(1);
  expect(connection.status().downloadError).toEqual(new Error('pull response does not match local cookie'));
  await retried(timers, fetched);
  connection.stop();
});

test('cancels backoff timer on stop during pull failure retry wait', async () => {
  const timers: { delay: number; cancelled: boolean }[] = [];
  const connection = await pulled(
    async () => new Response('cloud error', { status: 500 }),
    (_, delay) => {
      if (delay === receiveTimeout) return () => undefined;
      const timer = { delay, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  );
  expect(connection.status().downloadError?.message).toContain('500');
  expect(timers.filter(({ cancelled }) => !cancelled)).toHaveLength(1);
  connection.stop();
  await flush();
  expect(timers.filter(({ cancelled }) => !cancelled)).toEqual([]);
});

test('a shared space pull answered 412, which the cloud sends only to a private schema fingerprint, records a failed status', async () => {
  const fetched: string[] = [];
  const connection = await pulled(
    async (address) => {
      fetched.push(address);
      return new Response('precondition failed', { status: 412 });
    },
    () => () => undefined,
    (device) => device.shared('cabinet', [sqliteTable('plan', { id: text().primaryKey() })]),
  );
  expect(fetched).toHaveLength(1);
  expect(connection.status().downloadError).toEqual(new Error('pull failed (HTTP 412)'));
  connection.stop();
});

test('a pull an auth proxy answers 200 with its sign-in page keeps the pending writes and retries with backoff', async () => {
  const reported = captureReported();
  const device = new Device(deviceStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), tables);
  await write(device, (tx) => tx.insert(note).values({ id: 'n1' }));
  const fetched: string[] = [];
  const timers: (() => void)[] = [];
  const signIn = '<!DOCTYPE html><html><body><form action="/login"></form></body></html>';
  const connection = new Connection(device.private, {
    url,
    token: async () => 'valid',
    socket: () => ({}) as WebSocket,
    // fetch follows a proxy's redirect to its sign-in page and reports that page's 200
    fetch: async (address) => {
      fetched.push(address);
      return new Response(signIn);
    },
    schedule: (run, delay) => {
      if (delay !== receiveTimeout) timers.push(run);
      return () => undefined;
    },
  });
  connection.start();
  for (let step = 0; step < 10; step += 1) await flush();
  expect(reported).toEqual([expect.stringContaining('invalid notification: <!DOCTYPE html>')]);
  expect(connection.status().downloadError?.message).toBe(reported[0]);
  expect(device.private.pendingCount()).toBe(1);
  expect(fetched).toHaveLength(1);
  await retried(timers, fetched);
  expect(device.private.pendingCount()).toBe(1);
  connection.stop();
});

test('a 409 naming the device protocol version itself (a garbled answer) reads as an older cloud: retries with backoff without updateNeeded', async () => {
  const backoffs: number[] = [];
  const connection = await pulled(
    async () => new Response(String(protocolVersion), { status: 409 }),
    (_, delay) => {
      if (delay !== receiveTimeout) backoffs.push(delay);
      return () => undefined;
    },
  );
  const older = new Error(`cloud sync protocol is older (version ${protocolVersion}); wait for cloud deployment to finish`);
  expect(connection.status()).toMatchObject({ connected: false, connecting: true, updateNeeded: false, downloadError: older });
  expect(backoffs).toHaveLength(1);
  connection.stop();
});

/** Starts `syncing` and runs each reconnect at once, until the device connects or stops retrying. */
async function reconnects(rows: number, respond: Respond) {
  const { space, device, connection, driver, settle, fire } = syncing(rows, respond);
  connection.start();
  await settle();
  for (let step = 0; step < 50 && driver.sockets.length === 0 && (await fire()); step += 1);
  const status = connection.status();
  connection.stop();
  return { delays: driver.delays, connected: driver.sockets.length > 0, status, cookie: device.private.cookie(), head: space.head() };
}

test.for([
  { failure: 'is cut', respond: (answers: string[]) => droppedResponse(answers[0] ?? '') },
  { failure: 'holds an unreadable answer', respond: (answers: string[]) => framedResponse(answers[0] ?? '', garbled) },
])(
  'a pull before connecting that $failure after each chunk it lands retries at the first backoff delay each time, until the device connects',
  async ({ respond }) => {
    captureReported();
    const { delays, connected, cookie, head } = await reconnects(5, respond);
    expect([connected, cookie]).toEqual([true, head]);
    expect(delays.length).toBeGreaterThan(2);
    expect(new Set(delays)).toEqual(new Set([rustLimits().baseDelay / 2]));
  },
);

test('a pull before connecting that fails before landing a chunk keeps growing the backoff', async () => {
  const { delays, connected } = await reconnects(5, (answers, sent) =>
    sent <= 4 ? new Response('cloud error', { status: 500 }) : framedResponse(...answers),
  );
  const { baseDelay } = rustLimits();
  expect([connected, delays]).toEqual([true, [baseDelay / 2, baseDelay, baseDelay * 2, baseDelay * 4]]);
});

test.for([
  {
    meets: 'another account',
    respond: (answers: string[], sent: number) =>
      sent === 1 ? framedResponse(answers[0] ?? '', JSON.stringify({ ...JSON.parse(answers[1] ?? ''), space: 'bob' })) : framedResponse(),
    stops: { downloadError: expect.any(AccountMismatchError) },
  },
  {
    meets: 'a newer cloud (409)',
    respond: (answers: string[], sent: number) =>
      sent === 1 ? framedResponse(answers[0] ?? '') : new Response(String(protocolVersion + 1), { status: 409 }),
    stops: { updateNeeded: true },
  },
])('a pull before connecting that meets $meets after landing a chunk stops without retrying', async ({ respond, stops }) => {
  captureReported();
  const { delays, connected, status } = await reconnects(5, respond);
  expect([connected, delays]).toEqual([false, []]);
  expect(status).toMatchObject({ connected: false, connecting: false, ...stops });
});

test('a pull before connecting landing a chunk retries at the first delay without resetting the count: a later failure waits as long as before', async () => {
  const { connection, driver, settle, fire, close, memos } = syncing(0, (answers) => framedResponse(...answers));
  connection.start();
  await settle();
  expect(driver.sockets).toHaveLength(1);
  const { maxDelay, baseDelay } = rustLimits();
  // Evicted for too many connections: the device waits the longest delay, and keeps it while the cloud asks for a pull first
  await close(tooManyConnections);
  await fire();
  await close(pullNeeded);
  memos(5);
  driver.respond = (answers) => droppedResponse(answers[0] ?? '');
  await fire();
  driver.respond = () => new Response('cloud error', { status: 500 });
  await fire();
  driver.respond = (answers) => framedResponse(...answers);
  await fire();
  expect(driver.delays).toEqual([maxDelay / 2, maxDelay / 2, baseDelay / 2, maxDelay / 2]);
  expect(driver.sockets).toHaveLength(3);
  connection.stop();
});
