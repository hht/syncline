import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import type { HostMessage, WorkerMessage } from '../../src/expo/worker.ts';
import { eachHostile, expectTaken, isRecord, isRetired, namespaceOf, refusal } from '../support/test-hostile.ts';

// The page and its Worker wired together over the real core: only OPFS and the network are replaced, and each message crosses in a task
// of its own, as a browser delivers postMessage.

vi.mock('../../rust/target/web/syncline_wasm.js', async () => {
  const { rustStorage } = await import('../support/test-rust.ts');
  return {
    default: async () => undefined,
    Files: { install: async () => ({ open: () => rustStorage().database, remove: () => undefined }) },
  };
});
vi.mock('../../rust/target/web/syncline_wasm_bg.wasm', () => ({ default: '' }));

/** The page's end of the Worker: what it posts reaches the Worker's scope in a later task. */
class LinkedWorker {
  static created: LinkedWorker | undefined;
  onmessage: ((event: { data: WorkerMessage }) => void) | null = null;
  constructor() {
    LinkedWorker.created = this;
  }
  postMessage(message: HostMessage) {
    setTimeout(() => scope.onmessage?.({ data: structuredClone(message) }));
  }
}

const scope = Object.assign(new EventTarget(), {
  postMessage: (message: WorkerMessage) => setTimeout(() => LinkedWorker.created?.onmessage?.({ data: structuredClone(message) })),
  onmessage: null as ((event: { data: HostMessage }) => void) | null,
});
vi.stubGlobal('self', scope);
vi.stubGlobal('Worker', LinkedWorker);
// Offline: pulls never answer, so pending writes stay pending.
vi.stubGlobal('fetch', () => new Promise(() => undefined));
await import('../../src/expo/worker.ts');
const { openSyncline } = await import('../../src/expo/web.ts');

const note = sqliteTable('note', { id: text().primaryKey() });

test('status counts a local write as pending once write() resolves', async () => {
  const space = openSyncline({ name: 'linked', userID: 'u1', schema: { note }, url: 'https://sync.test/space', token: async () => 't' });
  await space.waitForReady();

  await space.write(async (tx) => tx.insert(note).values({ id: 'a' }));
  expect(space.status().pending).toBe(1);

  await space.write(async (tx) => tx.insert(note).values({ id: 'b' }));
  expect(space.status().pending).toBe(2);
  await space.close();
});

type Options = Parameters<typeof openSyncline>[0];

/** Opens with options and returns undefined once the space is ready, or the error refusing them, thrown or rejected. */
async function openRefusal(options: Partial<Options>) {
  let space: ReturnType<typeof openSyncline> | undefined;
  const refused = await refusal(async () => {
    space = openSyncline({
      name: 'linked',
      userID: 'u1',
      schema: { note },
      url: 'https://sync.test/space',
      token: async () => 't',
      ...options,
    });
    await space.waitForReady();
  });
  await space?.close();
  return refused;
}

// Each option as its documentation states it, independent of how the code checks it.
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.isWellFormed();
const positiveInteger = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1;
const boolean = (value: unknown) => typeof value === 'boolean';
const local = sqliteTable('local', { id: text().primaryKey() });
// Records of tables, empty ones included; no other hostile value holds a table.
const tables = (value: unknown) => isRecord(value) && Object.values(value).every((table) => table === note || table === local);
const httpsURL = (value: unknown) => {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !value.includes('?') && !value.includes('#');
};

test.for([
  // A file name on every platform: the database file is the name with .db added, in the app's directory.
  { option: 'name', legal: (value: unknown) => nonEmpty(value) && !/[/\\\0]/.test(value), edges: ['linked', 'a.b', 'é'] },
  { option: 'userID', legal: nonEmpty, edges: ['u1', 'u\0'] },
  {
    option: 'url',
    legal: httpsURL,
    edges: [
      'https://sync.test/space',
      'http://sync.test/space',
      'wss://sync.test/space',
      'https://sync.test/space?a=1',
      'https://sync.test/space#a',
      'sync.test',
    ],
  },
  { option: 'token', legal: (value: unknown) => typeof value === 'function', edges: [] },
  { option: 'allowCleartext', legal: boolean, edges: [] },
  { option: 'discardPending', legal: boolean, edges: [] },
  { option: 'schema', legal: tables, edges: [{ note }, namespaceOf({ note }), note, { note, size: 1 }] },
  { option: 'localOnly', legal: tables, edges: [{ local }, namespaceOf({ local }), local] },
  { option: 'readOnly', legal: (value: unknown) => Array.isArray(value) && value.length === 0, edges: [] },
  {
    option: 'atomic',
    legal: (value: unknown) => Array.isArray(value) && value.length === 0,
    edges: [[[]], [[note.id]], [[note.id, note.id]]],
  },
  { option: 'retired', legal: isRetired, edges: [['a.b'], ['gone', 'gone.note'], ['a', 1], ['a.b.c'], ['1a']] },
  { option: 'validation', legal: (value: unknown) => value instanceof Map, edges: [new Map()] },
  { option: 'checksumRowsPerDay', legal: positiveInteger, edges: [1_000_000] },
  { option: 'uploadDelay', legal: (value: unknown) => positiveInteger(value) && (value as number) <= 2 ** 31 - 1, edges: [] },
] as const)(
  'openSyncline takes $option as documented and refuses any other value with an error naming it',
  async ({ option, legal, edges }) => {
    const required = ['name', 'userID', 'url', 'token', 'schema'].includes(option);
    await eachHostile([...edges], async (value) =>
      expectTaken(await openRefusal({ [option]: value }), legal(value) || (value === undefined && !required), new RegExp(option, 'i')),
    );
  },
);

/** Opens a shared space with options beside a ready private space and returns undefined once it is ready, or the error refusing them. */
async function sharedRefusal(name: unknown, options: Record<string, unknown>) {
  const space = openSyncline({ name: 'linked', userID: 'u1', schema: { note }, url: 'https://sync.test/space', token: async () => 't' });
  const refused = await refusal(async () => {
    await space.waitForReady();
    const schema = { cabinet: sqliteTable('cabinet', { id: text().primaryKey() }) };
    const shared = space.openShared(
      name as string,
      { schema, url: 'https://sync.test/shared', ...options } as Parameters<typeof space.openShared>[1],
    );
    await shared.waitForReady();
  });
  await space.close();
  return refused;
}

test('openShared takes a non-empty well-formed name and refuses any other value with an error naming it', async () => {
  await eachHostile(['cabinet', 'a b'], async (value) => {
    expectTaken(await sharedRefusal(value, {}), nonEmpty(value), /shared space name/i);
  });
});

test.for([
  { option: 'schema', legal: tables, required: true, edges: [] },
  {
    option: 'url',
    legal: httpsURL,
    required: true,
    edges: ['https://sync.test/shared', 'http://sync.test/shared', 'https://sync.test/shared?a'],
  },
  { option: 'token', legal: (value: unknown) => typeof value === 'function', required: false, edges: [] },
  { option: 'userID', legal: nonEmpty, required: false, edges: ['u2'] },
] as const)(
  'openShared takes $option as documented and refuses any other value with an error naming it',
  async ({ option, legal, required, edges }) => {
    await eachHostile([...edges], async (value) =>
      expectTaken(
        await sharedRefusal('cabinet', { [option]: value }),
        legal(value) || (value === undefined && !required),
        new RegExp(option, 'i'),
      ),
    );
  },
);
