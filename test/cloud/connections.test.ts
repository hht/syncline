import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, expect, test, vi } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { readRows } from '../../src/cloud/limits.ts';
import { Server, type Socket } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import { expired, pullNeeded, tooManyConnections } from '../../src/protocol/messages.ts';
import { schemaMismatch } from '../../src/tables/declaration.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Connection limit per private space (connections): exceeding limit closes the oldest accepted socket with 1008 while new socket catches up normally.

const note = sqliteTable('note', { id: text().primaryKey() });

afterEach(() => {
  vi.useRealTimers();
});

test('connection limit configured to 2: third connection closes oldest accepted connection (sockets listed newest-to-oldest, matching workerd) while others remain open', () => {
  vi.useFakeTimers();
  const space = new Space(cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), [note]);
  const sockets: Socket[] = [];
  const server = new Server({ acceptWebSocket: (end) => sockets.unshift(end), getWebSockets: () => sockets }, space, undefined, undefined, {
    connections: 2,
  });
  const ends = [new RecordingSocket(), new RecordingSocket(), new RecordingSocket()];
  for (const end of ends) {
    vi.advanceTimersByTime(1000);
    server.accept(end, space.head(), Number.MAX_SAFE_INTEGER);
  }
  expect(ends.map(({ closed }) => closed)).toEqual([[1008], [], []]);
});

test('a connection limit that is not a positive integer throws on construction: a fraction or NaN would close no connection', () => {
  const space = new Space(cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY)'), [note]);
  for (const connections of [0, 1.5, Number.NaN])
    expect(
      () => new Server({ acceptWebSocket: () => undefined, getWebSockets: () => [] }, space, undefined, undefined, { connections }),
    ).toThrow('connections must be a positive integer');
});

const createNote = 'CREATE TABLE note (id TEXT PRIMARY KEY)';

/** Server over the given sockets, listed newest first as workerd lists them; events collects what it reports. */
function serving(sockets: Socket[] = [], connections?: number) {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note]);
  const events: SynclineEvent[] = [];
  const server = new Server(
    { acceptWebSocket: (end) => sockets.unshift(end), getWebSockets: () => sockets },
    space,
    undefined,
    (event) => events.push(event),
    connections === undefined ? {} : { connections },
  );
  return { cloud, space, events, server };
}

/** An open socket accepted at the given time (ms). */
function acceptedAt(at: number) {
  const socket = new RecordingSocket();
  socket.serializeAttachment({ expiresAt: Number.POSITIVE_INFINITY, acceptedAt: at });
  return socket;
}

test('credentials expire at their expiry instant: a socket accepted, pushing, or broadcast to from then closes with 4001 and gets nothing', () => {
  vi.useFakeTimers({ now: 10_000 });
  const { cloud, space, events, server } = serving();
  const late = new RecordingSocket();
  server.accept(late, space.head(), 10_000);
  expect([late.closed, late.sent]).toEqual([[expired], []]);
  expect(events).toEqual([{ type: 'connection.closed', code: expired, reason: 'expired' }]);
  const [pusher, listener, fresh] = [new RecordingSocket(), new RecordingSocket(), new RecordingSocket()];
  server.accept(pusher, space.head(), 11_000);
  server.accept(listener, space.head(), 12_000);
  server.accept(fresh, space.head(), Number.POSITIVE_INFINITY);
  vi.setSystemTime(11_000);
  server.receive(pusher, JSON.stringify([{ client: 'c1', id: 1, changes: [{ op: 'put', table: 'note', row: { id: 'n1' } }] }]));
  expect(pusher.closed).toEqual([expired]);
  expect(cloud.sql.exec('SELECT id FROM note').toArray()).toEqual([]);
  vi.setSystemTime(12_000);
  server.mutate((tx) => tx.insert(note, { id: 's1' }));
  // Each holds only its catch-up, but the socket still within its credentials, which also receives the write.
  expect([late, pusher, listener, fresh].map(({ sent, closed }) => [sent.length, closed])).toEqual([
    [0, [expired]],
    [1, [expired]],
    [1, [expired]],
    [2, []],
  ]);
});

test('sockets already closing do not count toward the connection limit, and a count within it closes none', () => {
  const closing = acceptedAt(0);
  closing.readyState = WebSocket.CLOSING;
  const open = [acceptedAt(1), acceptedAt(2)];
  for (const [sockets, connections] of [
    [[...open, closing], 3],
    [[...open], 4],
  ] as const) {
    const { space, server } = serving([...sockets], connections);
    server.accept(new RecordingSocket(), space.head(), Number.POSITIVE_INFINITY);
    expect([closing, ...open].map(({ closed }) => closed)).toEqual([[], [], []]);
  }
});

test('past the connection limit, the sockets accepted earliest close, whatever order the platform lists them in', () => {
  const [middle, latest, earliest] = [acceptedAt(2000), acceptedAt(3000), acceptedAt(1000)];
  const { space, events, server } = serving([middle, latest, earliest], 2);
  server.accept(new RecordingSocket(), space.head(), Number.POSITIVE_INFINITY);
  expect([earliest, middle, latest].map(({ closed }) => closed)).toEqual([[tooManyConnections], [tooManyConnections], []]);
  expect(events).toEqual([
    { type: 'connection.closed', code: tooManyConnections, reason: 'too many connections' },
    { type: 'connection.closed', code: tooManyConnections, reason: 'too many connections' },
  ]);
});

test('past the connection limit, sockets accepted in the same millisecond close in the order they were accepted', () => {
  // workerd lists sockets newest first.
  const [third, second, first] = [acceptedAt(1000), acceptedAt(1000), acceptedAt(1000)];
  const { space, server } = serving([third, second, first], 2);
  server.accept(new RecordingSocket(), space.head(), Number.POSITIVE_INFINITY);
  expect([first, second, third].map(({ closed }) => closed)).toEqual([[tooManyConnections], [tooManyConnections], []]);
});

test('a socket refused for its cookie at the connection limit closes no other', () => {
  const [older, newer] = [acceptedAt(1000), acceptedAt(2000)];
  const { space, server } = serving([newer, older], 2);
  for (const cookie of [null, { version: 7, nonce: 1 }]) {
    const refused = new RecordingSocket();
    server.accept(refused, cookie, Number.POSITIVE_INFINITY);
    refused.readyState = WebSocket.CLOSED;
    expect([refused, older, newer].map(({ closed }) => closed)).toEqual([[pullNeeded], [], []]);
  }
  server.accept(new RecordingSocket(), space.head(), Number.POSITIVE_INFINITY);
  expect([older, newer].map(({ closed }) => closed)).toEqual([[tooManyConnections], []]);
});

test('a socket without a cookie closes with 4000, and one declaring another schema with 4003, each before any catch-up', () => {
  const { space, events, server } = serving();
  const [bare, other] = [new RecordingSocket(), new RecordingSocket()];
  server.accept(bare, null, Number.POSITIVE_INFINITY);
  server.accept(other, space.head(), Number.POSITIVE_INFINITY, 'another schema');
  expect([bare, other].map(({ sent, closed }) => [sent, closed])).toEqual([
    [[], [pullNeeded]],
    [[], [schemaMismatch]],
  ]);
  expect(events).toEqual([
    { type: 'connection.closed', code: pullNeeded, reason: 'no cookie' },
    { type: 'connection.closed', code: schemaMismatch, reason: 'schema' },
  ]);
});

test('a space whose sync scope changed on open closes the open sockets still attached with 4000, leaving closing ones alone', () => {
  const cloud = cloudStorage(createNote, 'CREATE TABLE tag (id TEXT PRIMARY KEY)');
  new Space(cloud, [note]);
  const space = new Space(cloud, [note, sqliteTable('tag', { id: text().primaryKey() })]);
  const [open, closing] = [new RecordingSocket(), new RecordingSocket()];
  closing.readyState = WebSocket.CLOSING;
  const events: SynclineEvent[] = [];
  new Server({ acceptWebSocket: () => undefined, getWebSockets: () => [open, closing] }, space, undefined, (event) => events.push(event));
  expect([open.closed, closing.closed]).toEqual([[pullNeeded], []]);
  expect(events).toEqual([{ type: 'connection.closed', code: pullNeeded, reason: 'scope changed' }]);
});

test('a catch-up the read budget cuts short sends a hint to pull over HTTP, even when its partial chunk would fit a message', () => {
  const cloud = cloudStorage(createNote, 'CREATE TABLE former (id TEXT PRIMARY KEY)');
  const former = sqliteTable('former', { id: text().primaryKey() });
  const before = new Space(cloud, [note, former]);
  const cookie = before.head();
  before.mutate((tx) => {
    for (let index = 0; index < readRows; index += 1) tx.insert(former, { id: String(index) });
  });
  // The table leaves sync: catching up reads its commit entries but sends none of them.
  const space = new Space(cloud, [note]);
  const socket = new RecordingSocket();
  new Server<Socket>({ acceptWebSocket: () => undefined, getWebSockets: () => [] }, space).accept(socket, cookie, Number.POSITIVE_INFINITY);
  expect(socket.sent.map((text) => JSON.parse(text))).toEqual([{ hint: space.head() }]);
});

test('a server write pokes an open socket with its rows while another socket is closing', () => {
  const sockets: Socket[] = [];
  const { space, server } = serving(sockets);
  const open = new RecordingSocket();
  server.accept(open, space.head(), Number.POSITIVE_INFINITY);
  const closing = acceptedAt(0);
  closing.readyState = WebSocket.CLOSING;
  sockets.push(closing);
  server.mutate((tx) => tx.insert(note, { id: 'n1' }));
  expect(JSON.parse(open.sent.at(-1) ?? '{}')).toMatchObject({
    patch: [{ op: 'put', table: 'note', key: { id: 'n1' }, row: { id: 'n1' } }],
  });
  expect(closing.sent).toEqual([]);
});

test('past the connection limit, an expired socket closes as expired and makes room: none still within its credentials closes for it', () => {
  vi.useFakeTimers({ now: 10_000 });
  const valid = acceptedAt(1000);
  const lapsed = new RecordingSocket();
  lapsed.serializeAttachment({ expiresAt: 10_000, acceptedAt: 2000 });
  const { space, events, server } = serving([lapsed, valid], 2);
  server.accept(new RecordingSocket(), space.head(), Number.POSITIVE_INFINITY);
  expect([valid.closed, lapsed.closed]).toEqual([[], [expired]]);
  expect(events).toEqual([{ type: 'connection.closed', code: expired, reason: 'expired' }]);
});
