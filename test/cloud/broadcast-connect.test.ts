import { expect, test, vi } from 'vitest';
import { expired, pullNeeded } from '../../src/protocol/messages.ts';
import { project } from '../support/test-cabinet.ts';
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

test('a device whose pull landed writes of other subscriptions too takes later rounds from the connection, without pulling for each', async () => {
  const { space, cabinet, shard, commit, connect, pullAll, projects } = await setup();
  const socket = await connect();
  await cabinet.notified(last(socket), false);
  const heard = () => cabinet.notified(JSON.parse(socket.sent.at(-1) ?? ''), false);
  // A round too large to send becomes a hint, and another subscription's write lands before the pull it sets off
  const base = space().head();
  space().mutate((tx) => tx.upsert(project, { id: 'p2', status: 'published' }), 0);
  await shard().notify(space().round(0, base));
  await heard();
  await commit('secret', 'draft');
  await pullAll();
  expect(cabinet.behind()).toBe(false);
  // The next round starts past the device, which is past the last change the shard told it of
  await commit('secret', 'draft');
  for (const id of ['p3', 'p4', 'p5']) {
    await commit(id);
    await heard();
    expect([cabinet.behind(), cabinet.cookie()], id).toEqual([false, space().head()]);
    await commit('secret', 'draft');
  }
  expect(projects().map(({ id }) => id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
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
