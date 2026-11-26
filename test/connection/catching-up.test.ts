import { expect, test, vi } from 'vitest';
import { receiveTimeout } from '../../src/expo/shell.ts';
import type { SyncStatus } from '../../src/expo/status.ts';
import { flush, withFakeTimers } from '../support/test-drive.ts';
import { captureReported } from '../support/test-errors.ts';
import { workbook, write } from '../support/test-schema.ts';
import { failOnce, injectedError } from '../support/test-storage.ts';
import { linked, reconnect } from './test-connection.ts';

// Pulling while connected: errors, timeouts, and unusable or stale responses are retried with backoff on the same link.

/** Connected device recording its statuses (`seen`); a cloud write announced by a hint starts a pull, which `arm` runs just before. */
async function hinted({
  arm,
  ...options
}: Parameters<typeof linked>[0] & { arm?: (harness: Awaited<ReturnType<typeof linked>>) => void } = {}) {
  const harness = await linked(options);
  const seen: SyncStatus[] = [];
  harness.connection.onStatus((status) => seen.push(status));
  harness.space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'brick' }));
  arm?.(harness);
  harness.message(JSON.stringify({ hint: harness.space.head() }));
  await flush();
  return { ...harness, seen };
}

/** Token answering every request but the second (the pull after the hint), which never answers; `calls` counts requests. */
function hanging() {
  const tokens = { calls: 0 };
  const token = () => {
    tokens.calls += 1;
    return tokens.calls === 2 ? new Promise<string>(() => undefined) : Promise.resolve('valid');
  };
  return { tokens, token };
}

/** Asserts the device caught up with the cloud on the link it had, with no error left. */
async function caughtUp({ space, device, connection, sockets }: Awaited<ReturnType<typeof hinted>>) {
  await vi.waitFor(() => expect(device.private.cookie()).toEqual(space.head()));
  expect([sockets.length, connection.status().connected, connection.status().downloadError]).toEqual([1, true, undefined]);
  connection.stop();
}

test('a hint on the private space pulls right away: only shared spaces spread their pulls', () =>
  withFakeTimers(async () => {
    const harness = await hinted();
    // No timer advances: a jitter timer would hold the pull back
    await settle();
    expect(harness.fetched).toHaveLength(1);
    await caughtUp(harness);
  }));

/** Settles the promises a pull goes through (token, fetch, landing) without advancing the fake clock. */
async function settle() {
  for (let step = 0; step < 10; step += 1) await flush();
}

test('pulls toward a hint the cloud never reaches wait a doubling backoff between them', () =>
  withFakeTimers(async () => {
    // Jitter just under 1 makes retry n wait 999 × 2^n ms; each token takes a turn of the event loop, so pulls sent back to back show
    const token = () => new Promise<string>((resolve) => setImmediate(() => resolve('valid')));
    const { space, fetched, message, connection } = await linked({ random: () => 0.999, token });
    message(JSON.stringify({ hint: { ...space.head(), version: space.head().version + 50 } }));
    await settle();
    const counts = [fetched.length];
    for (const delay of [998, 1, 1997, 1, 3995, 1]) {
      vi.advanceTimersByTime(delay);
      await settle();
      counts.push(fetched.length);
    }
    expect(counts).toEqual([1, 1, 2, 2, 3, 3, 4]);
    connection.stop();
  }));

test('a hint at the version the device holds pulls once and settles at once: a pull landing where it started is no stall when not behind', () =>
  withFakeTimers(async () => {
    const { space, fetched, message, connection } = await linked({ random: () => 0.999 });
    message(JSON.stringify({ hint: space.head() }));
    await settle();
    expect([fetched.length, connection.status().downloading]).toEqual([1, false]);
    vi.advanceTimersByTime(1000);
    await settle();
    expect(fetched).toHaveLength(1);
    connection.stop();
  }));

test('a hint arriving while the private space pulls keeps the link: only a stale shared space reconnects', () =>
  withFakeTimers(async () => {
    const { token } = hanging();
    const harness = await hinted({ token });
    const { space, sockets, message } = harness;
    space.mutate((tx) => tx.insert(workbook, { id: 'w3', note: 'tile' }));
    message(JSON.stringify({ hint: space.head() }));
    await flush();
    expect([sockets.length, sockets[0]?.closed]).toEqual([1, false]);
    vi.advanceTimersByTime(receiveTimeout);
    await caughtUp(harness);
  }));

test('a token request for a pull while connected that times out records the error and retries the pull without dropping the link', () =>
  withFakeTimers(async () => {
    const { tokens, token } = hanging();
    const harness = await hinted({ token });
    expect(harness.fetched).toEqual([]);
    vi.advanceTimersByTime(receiveTimeout);
    await caughtUp(harness);
    expect(harness.seen).toContainEqual(
      expect.objectContaining({ connected: true, downloadError: new Error('token request timed out (30s)') }),
    );
    expect([tokens.calls, harness.fetched.length]).toEqual([3, 1]);
  }));

test.each([
  { fault: 'a read building the pull request', sql: 'SELECT client FROM _syncline_pending', fetches: 1 },
  { fault: 'a write landing the response', sql: 'INSERT INTO _syncline_cookie (version', fetches: 2 },
])('an error on $fault while connected is reported and the pull retried with backoff; the link stays up', ({ sql, fetches }) =>
  withFakeTimers(async () => {
    const reported = captureReported();
    const harness = await hinted({ arm: ({ storage }) => failOnce(storage, sql) });
    await vi.waitFor(() => expect(reported).toEqual([expect.stringMatching(injectedError)]));
    expect(harness.seen).toContainEqual(
      expect.objectContaining({ connected: true, downloadError: expect.objectContaining({ message: reported[0] }) }),
    );
    vi.advanceTimersByTime(0);
    await caughtUp(harness);
    expect(harness.fetched).toHaveLength(fetches);
  }),
);

test('a pull response that does not chain onto the unchanged local cookie records the error and pulls again with backoff', () =>
  withFakeTimers(async () => {
    const reported = captureReported();
    let responses = 0;
    // The first response answers from a cookie the device never had
    const respond = (response: object) => {
      responses += 1;
      return responses === 1 ? { ...response, base: { version: 999, nonce: 1 } } : response;
    };
    const harness = await hinted({ respond });
    vi.advanceTimersByTime(0);
    const mismatch = expect.objectContaining({ downloadError: new Error('pull response does not match local cookie') });
    await vi.waitFor(() => expect(harness.seen).toContainEqual(mismatch));
    vi.advanceTimersByTime(0);
    await caughtUp(harness);
    expect([harness.fetched.length, reported]).toEqual([2, []]);
  }));

test('a poke landing while a pull is in flight leaves its response stale: discarded without an error, the device caught up', () =>
  withFakeTimers(async () => {
    const reported = captureReported();
    let during: (() => void) | undefined;
    const respond = (response: object) => {
      const act = during;
      during = undefined;
      act?.();
      return response;
    };
    const { space, device, connection, fetched, message } = await linked({ respond });
    const seen: SyncStatus[] = [];
    connection.onStatus((status) => seen.push(status));
    // Once the pull request is answered, a write on the cloud reaches the device as a poke chaining onto its cookie
    during = () => message(JSON.stringify(space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'brick' }))));
    // A hint at the version the device holds still makes it pull
    message(JSON.stringify({ hint: space.head() }));
    await flush();
    vi.advanceTimersByTime(0);
    await vi.waitFor(() => expect(connection.status()).toMatchObject({ downloading: false }));
    expect(seen.map(({ downloadError }) => downloadError)).not.toContainEqual(expect.any(Error));
    const { connected, downloadError } = connection.status();
    expect([fetched.length, device.private.cookie(), reported, connected, downloadError]).toEqual([1, space.head(), [], true, undefined]);
    connection.stop();
  }));

test('a link closing while its pull waits for a token leaves no timer behind once reconnected', () =>
  withFakeTimers(async () => {
    const { tokens, token } = hanging();
    const harness = await linked({ token });
    const steady = vi.getTimerCount();
    harness.space.mutate((tx) => tx.insert(workbook, { id: 'w2', note: 'brick' }));
    harness.message(JSON.stringify({ hint: harness.space.head() }));
    await flush();
    vi.advanceTimersByTime(0);
    expect(tokens.calls).toBe(2);
    harness.sockets[0]?.socket.onclose?.(new CloseEvent('close', { code: 1006 }));
    // Reconnects well before the 30s token timeout would fire
    await reconnect(harness, 1000);
    expect(harness.connection.status()).toMatchObject({ connected: true, downloadError: undefined });
    expect(vi.getTimerCount()).toBe(steady);
    harness.connection.stop();
  }));

test.for([
  ['', []],
  // The pull is gone with the link: the read failing next, whether the landed chunk left staged chunks, is not reported.
  [' and a read failing after it', ['SELECT next FROM _syncline_stage']],
] as const)(
  'a pull landing that confirms a push whose next batch cannot be read%s breaks the link and stops the pull; it resumes on reconnecting',
  ([, after]) =>
    withFakeTimers(async () => {
      const harness = await linked();
      const { space, storage, device, connection, sockets, message } = harness;
      const reported = captureReported();
      await write(device, (tx) => tx.insert(workbook).values({ id: 'w2', note: 'brick' }));
      await flush();
      // The cloud executes the push but its confirmation reaches the device only through a pull
      harness.executedElsewhere();
      failOnce(storage, 'SELECT p.client, p.id, p.changes', ...after);
      message(JSON.stringify({ hint: space.head() }));
      await vi.waitFor(() => expect(sockets[0]?.closed).toBe(true));
      // Every fault fired
      expect(storage.database.inject('[]')).toBe(false);
      expect(reported).toEqual([expect.stringMatching(injectedError)]);
      expect(connection.status()).toMatchObject({ connected: false, downloading: false, pending: 0 });
      await reconnect(harness);
      expect([device.private.cookie(), connection.status().connected, connection.status().downloadError]).toEqual([
        space.head(),
        true,
        undefined,
      ]);
      connection.stop();
    }),
);

test('a hint above every version the cloud serves keeps the device pulling only until it reconnects: the new link forgets the target', () =>
  withFakeTimers(async () => {
    const token = () => new Promise<string>((resolve) => setImmediate(() => resolve('valid')));
    const harness = await linked({ random: () => 0.999, token });
    const { space, device, connection, fetched, sockets, message } = harness;
    // The cloud never reaches the version this hint names
    message(JSON.stringify({ hint: { ...space.head(), version: space.head().version + 50 } }));
    await settle();
    vi.advanceTimersByTime(999);
    await settle();
    expect([fetched.length, connection.status().downloading]).toEqual([2, true]);
    sockets[0]?.socket.onclose?.(new CloseEvent('close', { code: 1006 }));
    await reconnect(harness);
    await settle();
    const pulls = fetched.length;
    // Longer than the first two waits of the backoff a remembered target would pull with
    vi.advanceTimersByTime(3000);
    await settle();
    expect([fetched.length, device.private.cookie(), connection.status().connected, connection.status().downloading]).toEqual([
      pulls,
      space.head(),
      true,
      false,
    ]);
    connection.stop();
  }));
