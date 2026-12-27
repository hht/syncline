import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterAll, expect, test } from 'vitest';
import { expiresHeader } from '../../src/cloudflare/forward.ts';
import { subHeader, subscriptionHeader } from '../../src/cloudflare/shared-forward.ts';
import { type Cookie, subprotocol } from '../../src/protocol/messages.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { fannedOut } from '../worker/test-shared.ts';
import { inbox } from '../worker/test-socket.ts';

// Broadcast shards accept only forwarded connections carrying expiry epoch ms, subscription, and hash headers.

afterAll(() => fannedOut('cabinet'));

/** Sends a direct WebSocket upgrade request to a fresh broadcast shard with simulated forwarded headers. */
function upgrade(headers: Record<string, string>) {
  const cookie: Cookie = { version: 0, nonce: 0 };
  return env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`).fetch(pullURL('https://sync.test/cabinet', { cookie }), {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': subprotocol, ...headers },
  });
}

/** Connects directly to a broadcast shard with forwarded headers expiring at expiresAt epoch ms. */
async function connect(shard: DurableObjectStub, expiresAt: number) {
  const response = await shard.fetch(pullURL('https://sync.test/cabinet', { cookie: { version: 0, nonce: 0 } }), {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': subprotocol, [expiresHeader]: String(expiresAt), ...subscription, ...sub },
  });
  if (!response.webSocket) throw new Error('Expected WebSocket upgrade response');
  return response.webSocket;
}

const expires = { [expiresHeader]: String(Date.now() + 60_000) };
const subscription = { [subscriptionHeader]: '["[\\"all\\"]"]' };
const sub = { [subHeader]: 'h' };

test('accepts when all three required headers are present, answering with the protocol the device asked for', async () => {
  const response = await upgrade({ ...expires, ...subscription, ...sub });
  response.webSocket?.accept();
  response.webSocket?.close();
  expect([response.status, response.headers.get('Sec-WebSocket-Protocol')]).toEqual([101, subprotocol]);
});

test('rejects when expiry header is missing or empty, or when the subscription or its hash is missing', async () => {
  for (const headers of [
    { ...subscription, ...sub },
    { ...expires, ...subscription },
    { ...expires, ...sub },
    { [expiresHeader]: '', ...subscription, ...sub },
  ])
    await expect(upgrade(headers)).rejects.toThrow('WebSocket connection was not forwarded through the entry Worker');
});

/** A device connected to a fresh shard, past the hint it receives on connecting. */
async function listening() {
  const socket = await connect(env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`), Date.now() + 60_000);
  const next = inbox(socket);
  expect(await next()).toHaveProperty('message');
  return { socket, next };
}

// A message the shard reads closes the connection (below): the runtime answers pings without waking it.
test('answers a ping with a pong', async () => {
  const { socket, next } = await listening();
  // By literal, as the device core sends it.
  socket.send('ping');
  expect(await next()).toEqual({ pong: true });
});

test('a request that is not a WebSocket upgrade is refused with 405', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const response = await shard.fetch(pullURL('https://sync.test/cabinet', { cookie: { version: 0, nonce: 0 } }), {
    headers: { ...expires, ...subscription, ...sub },
  });
  expect(response.status).toBe(405);
});

test('a device writing to its shard socket is closed with 1003: devices only listen to shards', async () => {
  const { socket, next } = await listening();
  socket.send('{}');
  expect(await next()).toEqual({ close: 1003 });
});

/** Milliseconds until a token expires: longer than a connection takes under load, as one expired by then is closed without a message. */
const soonest = 2000;

test('an alarm closing the last connection leaves no alarm scheduled', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const soon = inbox(await connect(shard, Date.now() + soonest));
  expect(await soon()).toHaveProperty('message');
  await new Promise((resolve) => setTimeout(resolve, soonest));
  expect(await runDurableObjectAlarm(shard)).toBe(true);
  expect(await soon()).toEqual({ close: 4001 });
  expect(await runInDurableObject(shard, (_, state) => state.storage.getAlarm())).toBe(null);
});

test('closes expired connections via alarm with 4001 without active writes and reschedules alarm to next expiry minute', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const later = Date.now() + 3_600_000;
  const soon = inbox(await connect(shard, Date.now() + soonest));
  const kept = inbox(await connect(shard, later));
  expect(await soon()).toHaveProperty('message');
  expect(await kept()).toHaveProperty('message');
  await new Promise((resolve) => setTimeout(resolve, soonest));
  expect(await runDurableObjectAlarm(shard)).toBe(true);
  expect(await soon()).toEqual({ close: 4001 });
  const open = await runInDurableObject(shard, (_, state) =>
    state.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN),
  );
  expect(open).toHaveLength(1);
  expect(await runInDurableObject(shard, (_, state) => state.storage.getAlarm())).toBe(Math.ceil(later / 60_000) * 60_000);
});

test('connections accepted at once by a shard that has not read its alarm yet leave the alarm at the earliest expiry minute', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const soon = Date.now() + 120_000;
  await Promise.all([connect(shard, soon), connect(shard, soon + 480_000)]);
  expect(await runInDurableObject(shard, (_, state) => state.storage.getAlarm())).toBe(Math.ceil(soon / 60_000) * 60_000);
});

test('a connection expiring before the alarm moves it earlier, and one expiring after leaves it', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const alarm = () => runInDurableObject(shard, (_, state) => state.storage.getAlarm());
  const minute = (at: number) => Math.ceil(at / 60_000) * 60_000;
  const later = Date.now() + 600_000;
  await connect(shard, later);
  const soon = Date.now() + 120_000;
  await connect(shard, soon);
  expect(await alarm()).toBe(minute(soon));
  await connect(shard, later);
  expect(await alarm()).toBe(minute(soon));
});

// A past minute is set to now, which may be the time of the alarm in flight: a run for a time that sets that same time is never followed
// by another (workerd #7915).
test('a connection whose token expired on its way to the shard wakes it at a minute still to come, not at the minute it expired', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const before = Date.now();
  await connect(shard, Math.floor(before / 60_000) * 60_000 - 60_000);
  const alarm = await runInDurableObject(shard, (_, state) => state.storage.getAlarm());
  expect([alarm !== null && alarm > before, Number(alarm) % 60_000]).toEqual([true, 0]);
});

// Cloudflare bills each setAlarm as a row written, and connections arriving at once often expire in the same minute.
test('connections expiring in the minute the alarm is already set for write the alarm once', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const set: number[] = [];
  await runInDurableObject(shard, (_, state) => {
    const setAlarm = state.storage.setAlarm.bind(state.storage);
    Object.assign(state.storage, {
      setAlarm: (at: number) => {
        set.push(at);
        return setAlarm(at);
      },
    });
  });
  const soon = Date.now() + 120_000;
  await connect(shard, soon);
  await connect(shard, soon);
  expect(set).toEqual([Math.ceil(soon / 60_000) * 60_000]);
});

test('a shard keeps an alarm already stored, as by its instance before a restart, when a later connection arrives', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  const soon = Math.ceil((Date.now() + 120_000) / 60_000) * 60_000;
  // Set without the shard's knowledge, as by the instance before a restart
  await runInDurableObject(shard, (_, state) => state.storage.setAlarm(soon));
  await connect(shard, Date.now() + 600_000);
  expect(await runInDurableObject(shard, (_, state) => state.storage.getAlarm())).toBe(soon);
});

test('a connection whose expiry alarm fails to store is closed, and the next connection stores the alarm', async () => {
  const shard = env.CABINET_BROADCAST.getByName(`cabinet#${crypto.randomUUID()}`);
  await runInDurableObject(shard, (_, state) => {
    const setAlarm = state.storage.setAlarm.bind(state.storage);
    let failures = 1;
    Object.assign(state.storage, {
      setAlarm: (at: number) => (failures-- > 0 ? Promise.reject(new Error('injected setAlarm failure')) : setAlarm(at)),
    });
  });
  const expiresAt = Date.now() + 120_000;
  await expect(connect(shard, expiresAt)).rejects.toThrow('injected setAlarm failure');
  const socket = await connect(shard, expiresAt + 60_000);
  socket.accept();
  const { alarm, open } = await runInDurableObject(shard, async (_, state) => ({
    alarm: await state.storage.getAlarm(),
    open: state.getWebSockets().filter((each) => each.readyState === WebSocket.OPEN).length,
  }));
  expect([alarm, open]).toEqual([Math.ceil((expiresAt + 60_000) / 60_000) * 60_000, 1]);
  socket.close();
});
