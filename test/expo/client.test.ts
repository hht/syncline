import { getEventListeners } from 'node:events';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import { abortable, type Call, Client, encode } from '../../src/expo/client.ts';
import { idle } from '../connection/test-status.ts';

// The client side of the engine, driven through a send function standing in for the engine: what a channel reports before the core
// does, what a shared space sends, how a close settles, and how parameters encode.

const note = sqliteTable('note', { id: text().primaryKey() });
const options = { name: 'app', userID: 'u1', url: 'https://sync.test/space', token: async () => 't', schema: { note } };

/** A client whose calls land in sent. */
function engine() {
  const sent: Call[] = [];
  const client = new Client((call) => sent.push(call), options);
  /** Replies to the last call of a type. */
  const reply = (type: string, value: unknown = null) => {
    const call = sent.findLast((sentCall) => sentCall.type === type);
    client.receive([{ type: 'reply', id: call?.id as number, value } as never]);
  };
  return { client, sent, reply };
}

test('a channel reports connecting, with nothing pending, synced, or failed, until the core reports its status', () => {
  const { client } = engine();
  expect(client.open().status()).toEqual({ ...idle, connecting: true });
});

test('a shared space opened for a user names that user as the owner of its rows, and one opened for none names no owner', () => {
  const { client, sent } = engine();
  client.open();
  client.share('mine', { schema: { note }, url: 'https://sync.test/shared', token: async () => 't', userID: 'u2' });
  client.share('ours', { schema: { note }, url: 'https://sync.test/shared', token: async () => 't' });
  const shared = sent.filter(({ type }) => type === 'shared');
  expect(shared.map(({ name, owner }) => ({ name, owner }))).toEqual([
    { name: 'mine', owner: 'u2' },
    { name: 'ours', owner: undefined },
  ]);
  expect('owner' in (shared[1] as Call)).toBe(false);
});

test('closing settles once the engine replies, calling back and refusing every later call', async () => {
  const { client, reply } = engine();
  const closed = vi.fn();
  const closing = client.close({ type: 'close' }, closed);
  expect(closed).not.toHaveBeenCalled();
  reply('close');
  await closing;
  expect(closed).toHaveBeenCalledOnce();
  await expect(client.local.tablesOf('SELECT 1')).rejects.toThrow('Local database is closed');
});

test('parameters encode as JSON carries them: undefined as itself, which a JSON array writes as null; other values are refused naming their type', () => {
  expect(encode(undefined)).toBeUndefined();
  expect(JSON.stringify([encode(undefined)])).toBe('[null]');
  expect(() => encode({})).toThrow(new Error('Parameter must be a number, text, a boolean, null, or a Uint8Array: got Object'));
  expect(() => encode([1])).toThrow(new Error('Parameter must be a number, text, a boolean, null, or a Uint8Array: got Array'));
  expect(() => encode(1n)).toThrow(new Error('Parameter must be a number, text, a boolean, null, or a Uint8Array: got BigInt'));
});

test('an abortable call stops listening to its signal once it settles or the signal aborts', async () => {
  const done = new AbortController();
  await abortable(async () => undefined, done.signal);
  // It stops listening just after it settles.
  await new Promise((resolve) => setTimeout(resolve));
  expect(getEventListeners(done.signal, 'abort')).toHaveLength(0);
  const aborted = new AbortController();
  const call = abortable(() => new Promise(() => undefined), aborted.signal);
  aborted.abort(new Error('stop'));
  await expect(call).rejects.toThrow('stop');
  expect(getEventListeners(aborted.signal, 'abort')).toHaveLength(0);
});

// Call ids never come back, so a reply kept after its answer would only grow for as long as the database stays open.
test('an answered call is let go: nothing keeps its promise once the caller drops it', async () => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  const { client, sent, reply } = engine();
  const answered = await (async () => {
    const call = client.call({ type: 'tablesOf', sql: 'SELECT 1' } as never);
    reply(sent.at(-1)?.type as string);
    await call;
    return new WeakRef(call);
  })();
  await new Promise((resolve) => setTimeout(resolve, 0));
  collect();
  expect(answered.deref()).toBeUndefined();
});

test.for(['breaks', 'closes'] as const)(
  'a token the app gives once the engine %s is not sent: the call would start another engine',
  async (end) => {
    const sent: Call[] = [];
    const { promise: token, resolve } = Promise.withResolvers<string>();
    const client = new Client((call) => sent.push(call), { ...options, token: () => token });
    client.open();
    client.receive([{ type: 'token', request: 1, channel: '' }]);
    if (end === 'breaks') client.broken(new Error('crashed'));
    else {
      const closing = client.close({ type: 'close' }, () => undefined);
      client.receive([{ type: 'reply', id: sent.findLast(({ type }) => type === 'close')?.id as number } as never]);
      await closing;
    }
    const before = sent.length;
    resolve('late');
    await new Promise((settled) => setTimeout(settled));
    expect(sent.slice(before)).toEqual([]);
  },
);
