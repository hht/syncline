import { expect, test, vi } from 'vitest';
import { expired, pullNeeded } from '../../src/protocol/messages.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { last, setup, subscriptions, unsent } from './test-broadcast.ts';

// Connecting to a broadcast shard: connections it closes at once, how closing connections leave the expiry that schedules its next
// alarm, and what one connection's catch-up leaves untouched for the others.

test('a device connecting without a cookie is closed as needing a pull, and a closing connection does not set the next expiry, the earliest open one does', async () => {
  const { shard, connect, events } = await setup();
  const at = Date.now() + 60_000;
  const uncookied = new RecordingSocket();
  await shard().accept(uncookied, null, at - 1000, subscriptions.public);
  expect(uncookied.closed).toEqual([pullNeeded]);
  expect(events).toEqual([{ type: 'connection.closed', code: pullNeeded, reason: 'no cookie' }]);
  await connect('public', at + 1000);
  await connect('admin', at);
  expect(shard().closeExpired()).toBe(at);
});

test('a device connecting with a token already expired is closed as expired at once, with no catch-up, as a private space does', async () => {
  const { shard, events } = await setup();
  const late = new RecordingSocket();
  await shard().accept(late, { version: 1, nonce: 1 }, Date.now(), subscriptions.public);
  expect([late.closed, late.sent]).toEqual([[expired], []]);
  expect(events).toEqual([{ type: 'connection.closed', code: expired, reason: 'expired' }]);
});

test('an alarm closes a connection whose token expires at that very millisecond, as expired', async () => {
  const { shard, connect, events } = await setup();
  const at = Date.now() + 60_000;
  const expiring = await connect('public', at);
  const open = await connect('admin', at + 1);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const next = shard().closeExpired();
  vi.useRealTimers();
  expect(next).toBe(at + 1);
  expect([expiring.closed, open.closed]).toEqual([[expired], []]);
  expect(events).toEqual([{ type: 'connection.closed', code: expired, reason: 'expired' }]);
});

test('a connection closing while its catch-up query is out gets no catch-up', async () => {
  const { shard, cabinet } = await setup();
  const socket = new RecordingSocket();
  const accepting = shard().accept(socket, cabinet.cookie(), Number.MAX_SAFE_INTEGER, subscriptions.public);
  socket.readyState = WebSocket.CLOSING;
  await accepting;
  expect(socket.sent).toEqual([]);
});

test('a connection asks the shared space again once the last answer is exactly the query interval old', async () => {
  const { connect, asked } = await setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now();
  await connect();
  vi.setSystemTime(start + 4999);
  await connect();
  expect(asked).toEqual(['latest']);
  vi.setSystemTime(start + 5000);
  await connect();
  vi.useRealTimers();
  expect(asked).toEqual(['latest', 'latest']);
});

test('the answer to a connecting device catches up that connection only: a round still on its way to the shard reaches the devices already connected', async () => {
  const { space, shard, cabinet, restart, connect } = await setup();
  const earlier = await connect();
  // After a restart the shard holds no answer to reuse, so it asks the space for this device, at head, connecting before the round arrives
  restart();
  const { round } = unsent(space());
  expect(last(await connect('admin'))).toMatchObject({ cookie: round.cookie, patch: [] });
  await shard().notify(round);
  expect(last(earlier)).toMatchObject({ base: cabinet.cookie(), cookie: round.cookie, patch: [{ row: { id: 'p2' } }] });
});

test('a connection whose token expires while its catch-up query is out closes as expired, with no catch-up', async () => {
  const { shard, cabinet, restart, events } = await setup();
  restart();
  vi.useFakeTimers({ toFake: ['Date'] });
  const socket = new RecordingSocket();
  const accepting = shard().accept(socket, cabinet.cookie(), Date.now() + 1000, subscriptions.public);
  vi.setSystemTime(Date.now() + 1000);
  await accepting;
  vi.useRealTimers();
  expect([socket.sent, socket.closed]).toEqual([[], [expired]]);
  expect(events).toEqual([{ type: 'connection.closed', code: expired, reason: 'expired' }]);
});
