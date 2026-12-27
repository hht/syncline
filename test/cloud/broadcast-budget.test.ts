import { expect, test } from 'vitest';
import { Broadcast } from '../../src/cloud/broadcast.ts';
import type { Round } from '../../src/cloud/shared.ts';
import { socketLimit } from '../../src/protocol/messages.ts';
import { project } from '../support/test-cabinet.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { hinted, last, setup } from './test-broadcast.ts';

// Size limits on what a broadcast shard pushes: a notice past the WebSocket limit, or whose copies across the connections receiving it
// pass the memory budget, goes out as a hint instead.

test('pushes hints when filtered changes fit WebSocket limit but total serialized message exceeds limit', async () => {
  const { space, shard, connect } = await setup();
  const socket = await connect('admin');
  const base = space().head();
  space().mutate((tx) => tx.upsert(project, { id: 'p8', status: 'x'.repeat(socketLimit - 100) }));
  const round = space().round(64_000, base);
  expect(round.rows).toHaveLength(1);
  await shard().notify(round);
  expect(hinted(socket)).toEqual(round.cookie);
});

test('pushes hints when notice size multiplied by connections sharing same subscription and point exceeds memory budget', async () => {
  const { space, shard, connect } = await setup();
  const big = async (id: string) => {
    const base = space().head();
    // Single notice approaches WebSocket limit (socketLimit): 700 connections exceed budget collectively.
    space().mutate((tx) => tx.upsert(project, { id, status: 'x'.repeat(23_000) }));
    await shard().notify(space().round(socketLimit * 2, base));
  };
  const one = await connect('admin');
  await big('p8');
  expect(last(one)).toMatchObject({ patch: [{ row: { id: 'p8' } }] });
  const many = [one, ...(await Promise.all(Array.from({ length: 699 }, () => connect('admin'))))];
  await big('p9');
  for (const socket of many) expect(hinted(socket)).toEqual(space().head());
});

test('the memory budget covers every group of connections together: connections each with a subscription of its own get notices up to it, then hints', async () => {
  const sockets = Array.from({ length: 1000 }, () => new RecordingSocket());
  const at = (version: number) => ({ version, nonce: version });
  const known: Round = { base: at(1), cookie: at(1), incarnation: 1 };
  const broadcast = new Broadcast({ acceptWebSocket: () => undefined, getWebSockets: () => sockets }, async () => known);
  for (const [index, socket] of sockets.entries())
    await broadcast.accept(socket, at(1), Number.MAX_SAFE_INTEGER, { subscription: ['b', `own${index}`], sub: `s${index}` });
  const row = { table: 't', key: { id: 'a' }, row: { id: 'a', value: 'x'.repeat(20_000) }, now: ['b'], touched: ['b'] };
  await broadcast.notify({ base: at(1), cookie: at(2), incarnation: 1, rows: [row] });
  const sent = sockets.map((socket) => socket.sent.at(-1) as string);
  const notices = sent.filter((text) => text.length > 20_000);
  const total = notices.reduce((sum, text) => sum + text.length, 0);
  expect(total).toBeLessThanOrEqual(16_000_000);
  expect(total).toBeGreaterThan(16_000_000 - 21_000);
  for (const socket of sockets.slice(notices.length)) expect(hinted(socket)).toEqual(at(2));
});

test('pushes notices while notice size multiplied by connections sharing same subscription and point equals the memory budget exactly', async () => {
  // 800 connections spread their reconnects over 1,600 ms, and each receives a notice of exactly 20,000 characters: 16,000,000 in all.
  const sockets = Array.from({ length: 800 }, () => new RecordingSocket());
  const at = (version: number) => ({ version, nonce: version });
  const known: Round = { base: at(1), cookie: at(1), incarnation: 1 };
  const broadcast = new Broadcast({ acceptWebSocket: () => undefined, getWebSockets: () => sockets }, async () => known);
  const subscribed = { subscription: ['b'], sub: 's' };
  for (const socket of sockets) await broadcast.accept(socket, at(1), Number.MAX_SAFE_INTEGER, subscribed);
  const notice = (value: string) => ({
    base: at(1),
    cookie: at(2),
    lmids: {},
    patch: [{ op: 'put', table: 't', key: { id: 'a' }, row: { id: 'a', value } }],
    incarnation: 1,
    sub: 's',
    spread: 1600,
  });
  const value = 'x'.repeat(20_000 - JSON.stringify(notice('')).length);
  const text = JSON.stringify(notice(value));
  expect(text).toHaveLength(20_000);
  const row = { table: 't', key: { id: 'a' }, row: { id: 'a', value }, now: ['b'], touched: ['b'] };
  await broadcast.notify({ base: at(1), cookie: at(2), incarnation: 1, rows: [row] });
  for (const socket of sockets) expect(socket.sent.at(-1)).toBe(text);
});
