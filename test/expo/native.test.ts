import { expect, test, vi } from 'vitest';
import { PendingWritesError } from '../../src/expo/errors.ts';
import { openSyncline, syncOnce } from '../../src/expo/native.ts';

// Tests native client with mock native module; ordering is guaranteed natively by blocking on active core thread.

const started: string[] = [];
const removed: string[] = [];
const sent: Record<string, unknown>[] = [];
/** Whether each handle has pending writes, in the order the native module was told. */
const holds: [number, boolean][] = [];
/** What the next start throws, as the native module does when the system refuses it a thread. */
let refusal: Error | undefined;
const native = await vi.hoisted(async () =>
  (await import('../support/test-native.ts')).fakeNative({
    start: (name: string) => {
      const refused = refusal;
      refusal = undefined;
      if (refused) throw refused;
      return started.push(name);
    },
    send: (_: number, call: string) => sent.push(JSON.parse(call)),
    remove: async (name: string) => void removed.push(name),
    hold: (handle: number, pending: boolean) => holds.push([handle, pending]),
  }),
);
/** Names of the native modules required. */
const loads = vi.hoisted((): string[] => []);
const platform = vi.hoisted(() => ({ OS: 'ios' }));
vi.mock('expo', () => ({
  Platform: platform,
  requireNativeModule: (name: string) => {
    loads.push(name);
    return native.module;
  },
}));

const open = (name = 'native-test') =>
  openSyncline({ name, userID: 'u1', schema: {}, url: 'https://sync.test/space', token: async () => 'valid' });

test('reopening database under same name before close finishes does not throw "already open" and starts a new handle', () => {
  const first = open();
  void first.close().catch(() => undefined);
  expect(() => open()).not.toThrow();
  expect(started).toEqual(['native-test', 'native-test']);
});

test('a closed database takes no more messages: a status the core sends its handle after does not reach it', async () => {
  const space = open('native-closed');
  const handle = started.length;
  const closing = space.close();
  native.deliver({ handle, data: JSON.stringify([{ type: 'reply', id: sent.findLast(({ type }) => type === 'close')?.id }]) });
  await closing;
  const before = space.status();
  native.deliver({ handle, data: JSON.stringify([{ type: 'status', channel: '', status: { connected: true } }]) });
  expect(space.status()).toEqual(before);
});

test('deleting database after core thread panic succeeds without failing on panic error and removes file', async () => {
  const space = open('native-broken');
  native.deliver({ handle: started.length, data: JSON.stringify([{ type: 'broken', message: 'Syncline core thread crashed: ' }]) });
  await space.delete();
  expect(removed).toEqual(['native-broken']);
});

test('a database the system refuses a thread for rejects with the reason, closes without starting another, and its name can be opened again', async () => {
  const before = started.length;
  refusal = new Error('cannot start a thread');
  const refused = open('native-refused');
  await expect(refused.waitForReady()).rejects.toThrow('cannot start a thread');
  expect(refused.status().downloadError).toMatchObject({ message: 'cannot start a thread' });
  await expect(refused.tablesOf('SELECT 1')).rejects.toThrow();
  await refused.delete();
  expect(started.slice(before)).toEqual([]);
  expect(removed.at(-1)).toBe('native-refused');
  open('native-refused');
  expect(started.slice(before)).toEqual(['native-refused']);
});

test('opening blocked by PendingWritesError: sync() rejects with PendingWritesError and the name can be opened again with discardPending', async () => {
  const blocked = open('native-pending');
  const syncing = blocked.sync().catch((error: unknown) => error);
  const pending = { message: 'pending writes', pending: { owner: 'u0', count: 2 } };
  native.deliver({ handle: started.length, data: JSON.stringify([{ type: 'reply', id: 1, error: pending }]) });
  expect(await syncing).toBeInstanceOf(PendingWritesError);
  expect(await syncing).toMatchObject({ userID: 'u0', count: 2 });
  await expect(blocked.waitForReady()).rejects.toBeInstanceOf(PendingWritesError);
  expect(blocked.status().downloadError).toBeInstanceOf(PendingWritesError);
  expect(() =>
    openSyncline({
      name: 'native-pending',
      userID: 'u1',
      schema: {},
      url: 'https://sync.test/space',
      token: async () => 'valid',
      discardPending: true,
    }),
  ).not.toThrow();
});

test('syncOnce opens without discardPending even when given it, so a background sync never discards pending writes', () => {
  void syncOnce({
    name: 'native-background',
    userID: 'u1',
    schema: {},
    url: 'https://sync.test/space',
    token: async () => 'valid',
    discardPending: true,
  }).catch(() => undefined);
  expect(sent.findLast(({ type }) => type === 'open')).toMatchObject({
    type: 'open',
    options: expect.not.objectContaining({ discardPending: true }),
  });
});

test('the native module is required once, by the name the iOS and Android modules declare, however many databases open', () => {
  open('native-first');
  open('native-second');
  expect(loads).toEqual(['Syncline']);
});

/** Opens a database and returns its handle and a function delivering a status of its private space with this many pending writes. */
function pendingOf(name: string) {
  open(name);
  const handle = started.length;
  const status = (pending: number) =>
    native.deliver({ handle, data: JSON.stringify([{ type: 'status', channel: '', status: { pending } }]) });
  return { handle, status };
}

test('on iOS, the native module hears only when a database starts and stops having pending writes, to keep the app running after it leaves the foreground until they upload', () => {
  holds.length = 0;
  const { handle, status } = pendingOf('native-hold');
  for (const pending of [0, 2, 1, 3, 0, 0, 1]) status(pending);
  expect(holds).toEqual([
    [handle, true],
    [handle, false],
    [handle, true],
  ]);
});

test('on Android, the native module is never told about pending writes', () => {
  holds.length = 0;
  platform.OS = 'android';
  const { status } = pendingOf('native-hold-android');
  status(1);
  status(0);
  platform.OS = 'ios';
  expect(holds).toEqual([]);
});
