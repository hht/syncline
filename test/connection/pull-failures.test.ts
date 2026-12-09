import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { receiveTimeout } from '../../src/expo/shell.ts';
import { protocolVersion } from '../../src/protocol/version.ts';
import { type ConnectionOptions, Device, type Mirror } from '../support/test-device.ts';
import { flush } from '../support/test-drive.ts';
import { captureReported } from '../support/test-errors.ts';
import { framedResponse } from '../support/test-requests.ts';
import { write } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';
import { Connection } from '../support/test-sync.ts';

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
