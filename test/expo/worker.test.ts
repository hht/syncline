import { expect, onTestFinished, test, vi } from 'vitest';

import type { HostMessage } from '../../src/expo/worker.ts';

// Verifies Worker error interception and deletion guards: unhandled errors/rejections are forwarded to page to avoid killing Worker.

const removed = vi.hoisted((): string[] => []);
const freed = vi.hoisted(() => ({ count: 0 }));
/** The host each open gave the core: its client ID and jitter sources. */
const hosts = vi.hoisted((): { randomUUID: () => unknown; random: () => number }[] => []);
/** What mounting OPFS throws, if anything (another Worker holding the files), for how many more mounts, and how many mounts ran. */
const mounting = vi.hoisted(() => ({ error: undefined as unknown, failures: Infinity, count: 0 }));
/** What wasm initialization received, and every input the core received. */
const inits = vi.hoisted((): unknown[] => []);
const controls = vi.hoisted((): string[] => []);
vi.mock('../../rust/target/web/syncline_wasm.js', () => ({
  default: async (options: unknown) => void inits.push(options),
  Files: {
    install: async () => {
      mounting.count += 1;
      if (mounting.error !== undefined && mounting.failures-- > 0) throw mounting.error;
      return {
        open: () => {
          // A call of type panic traps like a Rust panic does in WebAssembly; a trap leaves the Rust value borrowed,
          // so freeing it afterwards throws as wasm-bindgen does.
          let trapped = false;
          const traps = (text: string) => {
            trapped ||= text.includes('panic');
            return trapOn(text);
          };
          return {
            open: (text: string, host: (typeof hosts)[number]) => {
              hosts.push(host);
              return traps(text);
            },
            control: (text: string) => {
              controls.push(text);
              return traps(text);
            },
            free: () => {
              freed.count += 1;
              if (trapped) throw new Error('attempted to take ownership of Rust value while it was borrowed');
            },
          };
        },
        remove: (name: string) => removed.push(name),
      };
    },
  },
}));
vi.mock('../../rust/target/web/syncline_wasm_bg.wasm', () => ({ default: 'bundled.wasm' }));
const trapOn = vi.hoisted(() => (text: string) => {
  if (text.includes('panic')) throw new WebAssembly.RuntimeError('unreachable');
  // A status for the page and a timer, as an open emits them.
  if (text.includes('opening'))
    return JSON.stringify([
      { type: 'status', channel: '', status: { connected: false } },
      { type: 'schedule', timer: 1, delay: 300 },
    ]);
  // An error whose text only starts like JSON
  if (text.includes('braced')) throw new Error('{ is not JSON');
  // The core reports an open failure as Failure JSON.
  if (text.includes('switched'))
    throw new Error(JSON.stringify({ message: 'previous user (a) still has 2 pending writes', pending: { owner: 'a', count: 2 } }));
  return '[]';
});

const posted: unknown[] = [];
const scope = Object.assign(new EventTarget(), {
  postMessage: (message: unknown) => posted.push(message),
  onmessage: null as ((event: { data: HostMessage }) => void) | null,
});
vi.stubGlobal('self', scope);
await import('../../src/expo/worker.ts');

/** Dispatches a host call to the Worker and awaits its response. */
async function call(instance: number, call: HostMessage['call']) {
  const before = posted.length;
  scope.onmessage?.({ data: { instance, call } });
  await vi.waitFor(() => expect(posted.length).toBeGreaterThan(before));
  return posted.at(-1);
}

test('cancels unhandled Worker errors and rejections and forwards them as messages to page', async () => {
  const event = new Event('error', { cancelable: true }) as Event & { error?: unknown };
  event.error = new Error('Checksum mismatch');
  scope.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(posted).toEqual([{ type: 'error', error: expect.objectContaining({ message: 'Checksum mismatch' }) }]);

  // Forwards unhandled promise rejections as well.
  const rejection = new Event('unhandledrejection', { cancelable: true }) as Event & { reason?: unknown };
  rejection.reason = new Error('Unhandled rejection');
  scope.dispatchEvent(rejection);
  expect(rejection.defaultPrevented).toBe(true);
  expect(posted.at(-1)).toEqual({ type: 'error', error: expect.objectContaining({ message: 'Unhandled rejection' }) });
});

test('an unhandled error event without an error object (a script error) is forwarded by its message', () => {
  scope.dispatchEvent(Object.assign(new Event('error', { cancelable: true }), { error: null, message: 'Script error.' }));
  expect(posted.at(-1)).toEqual({ type: 'error', error: { message: 'Script error.' } });
});

test('rejects deleting database while open in another instance; deletes file after closing', async () => {
  await call(1, { type: 'open', id: 1, name: 'worker-test', options: {} });
  expect(await call(2, { type: 'close', id: 1, name: 'worker-test', remove: true })).toEqual({
    instance: 2,
    received: [{ type: 'reply', id: 1, error: expect.objectContaining({ message: expect.stringContaining('still open') }) }],
  });
  expect(removed).toEqual([]);

  await call(1, { type: 'close', id: 2, name: 'worker-test', remove: false });
  expect(await call(3, { type: 'close', id: 1, name: 'worker-test', remove: true })).toEqual({
    instance: 3,
    received: [{ type: 'reply', id: 1 }],
  });
  expect(removed).toEqual(['worker-test']);
});

test('an open the core refuses replies with its Failure as is and frees the database', async () => {
  const before = freed.count;
  expect(await call(6, { type: 'open', id: 1, name: 'worker-refused', options: { switched: true } })).toEqual({
    instance: 6,
    received: [
      { type: 'reply', id: 1, error: { message: 'previous user (a) still has 2 pending writes', pending: { owner: 'a', count: 2 } } },
    ],
  });
  expect(freed.count).toBe(before + 1);
});

test('an error whose text starts with a brace but is not Failure JSON is replied as an error, so the call settles', async () => {
  expect(await call(6, { type: 'open', id: 1, name: 'worker-braced', options: { braced: true } })).toEqual({
    instance: 6,
    received: [{ type: 'reply', id: 1, error: expect.objectContaining({ message: '{ is not JSON' }) }],
  });
});

test('calls from an instance other than the open one fail with "Local database is closed", and those without id get no reply', async () => {
  await call(7, { type: 'open', id: 1, name: 'worker-other', options: {} });
  expect(await call(8, { type: 'query', id: 1 })).toEqual({
    instance: 8,
    received: [{ type: 'reply', id: 1, error: expect.objectContaining({ message: 'Local database is closed' }) }],
  });
  const before = posted.length;
  scope.onmessage?.({ data: { instance: 8, call: { type: 'start' } } });
  await call(7, { type: 'close', id: 2, name: 'worker-other', remove: false });
  expect(posted.slice(before)).toEqual([{ instance: 7, received: [{ type: 'reply', id: 2 }] }]);
});

test('a call with no JSON form (a BigInt parameter) is answered with the error, and one without id is reported to the page', async () => {
  await call(10, { type: 'open', id: 1, name: 'worker-unserializable', options: {} });
  const error = expect.objectContaining({ message: 'Do not know how to serialize a BigInt' });
  expect(await call(10, { type: 'query', id: 2, sql: 'SELECT ?', params: [10n] })).toEqual({
    instance: 10,
    received: [{ type: 'reply', id: 2, error }],
  });
  expect(await call(10, { type: 'token', request: 1, token: 10n })).toEqual({ type: 'error', error });
  await call(10, { type: 'close', id: 3, name: 'worker-unserializable', remove: false });
});

test('the Worker loads the wasm from the URL the bundler gives, and an open replies, then delivers what its core emitted opening', async () => {
  const before = posted.length;
  await call(20, { type: 'open', id: 1, name: 'worker-opening', options: { opening: true } });
  expect(inits.at(-1)).toEqual({ module_or_path: 'bundled.wasm' });
  expect(posted.slice(before)).toEqual([
    { instance: 20, received: [{ type: 'reply', id: 1 }] },
    { instance: 20, received: [{ type: 'status', channel: '', status: { connected: false } }] },
  ]);
  await call(20, { type: 'close', id: 2, name: 'worker-opening', remove: false });
});

test('an open gives the core client IDs from crypto.randomUUID, a new one each time it asks', async () => {
  await call(23, { type: 'open', id: 1, name: 'worker-host', options: {} });
  const { randomUUID } = hosts.at(-1) ?? { randomUUID: () => undefined };
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const [first, second] = [randomUUID(), randomUUID()];
  expect([first, second]).toEqual([expect.stringMatching(uuid), expect.stringMatching(uuid)]);
  expect(first).not.toBe(second);
  await call(23, { type: 'close', id: 2, name: 'worker-host', remove: false });
});

test('opening a database while another is open closes that one: it is freed and its timers never reach its core', async () => {
  await call(21, { type: 'open', id: 1, name: 'worker-first', options: { opening: true } });
  const [freedBefore, controlsBefore] = [freed.count, controls.length];
  await call(22, { type: 'open', id: 1, name: 'worker-second', options: {} });
  await new Promise((resolve) => setTimeout(resolve, 350));
  expect([freed.count - freedBefore, controls.slice(controlsBefore)]).toEqual([1, [JSON.stringify({ type: 'close' })]]);
  await call(22, { type: 'close', id: 2, name: 'worker-second', remove: false });
});

// A trap leaves the Worker broken (the page discards it), so this runs last.
test('a core panic (WebAssembly trap) marks the Worker broken, whether opening or handling a call', async () => {
  expect(await call(4, { type: 'open', id: 1, name: 'worker-panic', options: { panic: true } })).toEqual({
    type: 'broken',
    error: expect.objectContaining({ message: 'unreachable' }),
  });
  await call(5, { type: 'open', id: 1, name: 'worker-panic', options: {} });
  expect(await call(5, { type: 'panic', id: 2 })).toEqual({ type: 'broken', error: expect.objectContaining({ message: 'unreachable' }) });
});

// Each case loads a fresh Worker, whose OPFS mount fails: every open replies with the reason. Runs after the tests using the first
// Worker: each load replaces it and adds its error listeners to the scope.
test.each([
  {
    failure: 'OPFS is unavailable',
    error: new Error('SecurityError: The operation is insecure'),
    message: 'SecurityError: The operation is insecure',
  },
  { failure: 'mounting throws a non-Error value', error: 'storage refused', message: 'storage refused' },
])('a Worker whose OPFS mount fails because $failure replies to open with the reason', async ({ error, message }) => {
  Object.assign(mounting, { error, failures: Infinity });
  vi.resetModules();
  await import('../../src/expo/worker.ts');
  expect(await call(9, { type: 'open', id: 1, name: 'worker-locked', options: {} })).toEqual({
    instance: 9,
    received: [{ type: 'reply', id: 1, error: expect.objectContaining({ message }) }],
  });
});

/** What mounting OPFS throws while another Worker holds the files. */
const held = new Error('NoModificationAllowedError: Access Handles cannot be created');

/** Loads a fresh Worker, under fake timers, whose OPFS mounts fail as held `failures` times; returns the number of messages posted before. */
async function heldWorker(failures: number) {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  Object.assign(mounting, { error: held, failures, count: 0 });
  vi.resetModules();
  await import('../../src/expo/worker.ts');
  return posted.length;
}

test("after a reload, a Worker waits for the files the previous page's Worker still holds until that Worker ends", async () => {
  const before = await heldWorker(7);
  scope.onmessage?.({ data: { instance: 11, call: { type: 'open', id: 1, name: 'worker-handover', options: {} } } });
  // 8 attempts, waiting 300 ms times the attempt number after each failure: 8.4 s in all.
  await vi.advanceTimersByTimeAsync(8399);
  expect(posted.length).toBe(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(posted.slice(before)).toEqual([{ instance: 11, received: [{ type: 'reply', id: 1 }] }]);
  expect(mounting.count).toBe(8);
});

test('a tab another tab keeps out fails to open after 8.4 s, and opens without reloading once that tab closes', async () => {
  const before = await heldWorker(Infinity);
  scope.onmessage?.({ data: { instance: 12, call: { type: 'open', id: 1, name: 'worker-held', options: {} } } });
  await vi.advanceTimersByTimeAsync(8400);
  const message = 'Local database is open in another tab: web supports only one tab at a time; close other tabs and reload';
  expect(posted.slice(before)).toEqual([
    { instance: 12, received: [{ type: 'reply', id: 1, error: expect.objectContaining({ message }) }] },
  ]);
  mounting.error = undefined;
  expect(await call(13, { type: 'open', id: 1, name: 'worker-held', options: {} })).toEqual({
    instance: 13,
    received: [{ type: 'reply', id: 1 }],
  });
});
