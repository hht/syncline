import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Broadcast } from '../../src/cloud/broadcast.ts';
import type { Round } from '../../src/cloud/shared.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { cookieOf } from './test-fanout.ts';

// Verifies that a connection the shard left behind is sent no rows past the changes it missed, but a hint, whatever left it behind: its
// device lands rows based at or before its cookie, so it would lose those changes and never know.

beforeEach(() => void vi.stubGlobal('reportError', () => undefined));
afterEach(() => void vi.unstubAllGlobals());

const subscribed = { subscription: ['mine'], sub: 'sub-mine' };

/** The round after `base` up to `version`, each version changing one row in `bucket`. */
const round = (base: number, version: number, { bucket = 'mine', incarnation = 1 } = {}): Round => ({
  base: cookieOf(base),
  cookie: cookieOf(version),
  incarnation,
  rows: Array.from({ length: version - base }, (_, index) => base + 1 + index).map((v) => ({
    table: 't',
    key: { v },
    row: { v },
    now: [bucket],
    touched: [bucket],
  })),
});

/** A shard whose queries for the latest round the test answers, in the order asked. */
function setup() {
  const sockets: RecordingSocket[] = [];
  const asked: { resolve: (round: Round) => void; reject: (error: Error) => void }[] = [];
  const latest = () => new Promise<Round>((resolve, reject) => asked.push({ resolve, reject }));
  const start = () =>
    new Broadcast({ acceptWebSocket: (socket: RecordingSocket) => void sockets.push(socket), getWebSockets: () => sockets }, latest);
  let shard = start();
  /** Connects a device at `version`; `answer` settles the query it causes, if any. */
  const connect = async (version: number, answer: (query: (typeof asked)[0]) => void) => {
    const socket = new RecordingSocket();
    const accepted = shard.accept(socket, cookieOf(version), Number.MAX_SAFE_INTEGER, subscribed);
    await Promise.resolve();
    const query = asked.pop();
    if (query) answer(query);
    await accepted;
    return socket;
  };
  /** Resets or evicts the shard, whose connections stay. */
  const forget = () => {
    shard = start();
  };
  return { asked, connect, notify: (sent: Round) => shard.notify(sent), forget };
}

/** What a connection was sent: `[base, version, rows]` for rows and the version for a hint. */
const sent = (socket: RecordingSocket) =>
  socket.sent.map((text) => {
    const { hint, base, cookie, patch } = JSON.parse(text);
    return hint ? hint.version : [base.version, cookie.version, patch.map(({ key }: { key: { v: number } }) => key.v)];
  });

test('a connection whose catch-up query failed at a version the shard went back to', async () => {
  const { connect, notify, forget } = setup();
  // The shard acknowledged 3, forgot it, and hears of 2 late; the device connects at 2
  await notify(round(2, 3));
  forget();
  await notify(round(1, 2));
  const socket = await connect(2, ({ reject }) => reject(new Error('overloaded')));
  forget();
  await notify(round(3, 4));
  expect(sent(socket)).toEqual([2, 4]);
});

test('a connection caught up with an answer older than a round that overtook it', async () => {
  const { asked, connect, notify, forget } = setup();
  await notify(round(1, 2));
  // A late round of a space since rebuilt makes the shard ask; the answer, at 2, arrives after the round to 3
  const late = notify(round(1, 1, { incarnation: 9 }));
  const answer = asked.pop();
  await notify(round(2, 3));
  answer?.resolve({ ...round(2, 2), rows: [] });
  await late;
  const socket = await connect(2, ({ resolve }) => resolve({ ...round(3, 3), rows: [] }));
  forget();
  await notify(round(3, 4));
  expect(sent(socket)).toEqual([3, [3, 4, [4]]]);
});

test('a connection told of a late round while its catch-up query was out, which then failed', async () => {
  const { asked, connect, notify, forget } = setup();
  const connecting = connect(3, (query) => asked.push(query));
  await Promise.resolve();
  await notify(round(3, 4));
  asked.pop()?.reject(new Error('overloaded'));
  const socket = await connecting;
  forget();
  // The shard acknowledged 8 before it heard of 4
  await notify(round(8, 9));
  expect(sent(socket)).toEqual([4, 9]);
});

test('rounds without a relevant change leave a connection holding everything, through a shard that forgets', async () => {
  const { connect, notify, forget } = setup();
  const socket = await connect(2, ({ resolve }) => resolve({ ...round(2, 2), rows: [] }));
  await notify(round(2, 3, { bucket: 'other' }));
  forget();
  await notify(round(3, 4, { bucket: 'other' }));
  forget();
  await notify(round(4, 5));
  expect(sent(socket)).toEqual([
    [2, 2, []],
    [2, 5, [5]],
  ]);
});

test('connections last pushed the same point, each by its own record, one of them from an earlier release, which kept only the point', async () => {
  const { connect, notify } = setup();
  const answered = ({ resolve }: { resolve: (round: Round) => void }) => resolve({ ...round(2, 2), rows: [] });
  const [earlier, current, at3] = [await connect(2, answered), await connect(2, answered), await connect(2, answered)];
  await notify(round(2, 3, { bucket: 'other' }));
  const kept = (version: number) => ({
    expiresAt: Number.MAX_SAFE_INTEGER,
    ...subscribed,
    pushed: { cookie: cookieOf(version), incarnation: 1 },
  });
  earlier.serializeAttachment(kept(2));
  at3.serializeAttachment(kept(3));
  await notify(round(3, 4));
  expect([earlier, current, at3].map((socket) => sent(socket).at(-1))).toEqual([4, [2, 4, [4]], [3, 4, [4]]]);
});
