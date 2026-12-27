import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Server } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Mutation } from '../../src/protocol/messages.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Push batch workload is bounded (HandlePush in TLA+ models processes a prefix): accumulated by written rows
// (billed row writes, counting rolled-back rows; a 1-row write writes ~3 rows: the row, commit log, and client table).
// Stopping at the row cap confirms executed writes in the poke, allowing the device to push the remainder next;
// write quota consumes tokens only for executed writes.

const note = sqliteTable('note', { id: text().primaryKey() });
const createNote = 'CREATE TABLE note (id TEXT PRIMARY KEY)';

// Each write comes from its own client, so no two join one run (one commit; a run stops before the rows left, a case of its own).
const put = (n: number, ...rows: string[]): Mutation => ({
  client: `c${n}`,
  id: 1,
  changes: (rows.length > 0 ? rows : [`n${n}`]).map((row) => ({ op: 'put', table: 'note', row: { id: row } })),
});

/** Returns concatenated note IDs ordered by primary key. */
const notes = (cloud: ReturnType<typeof cloudStorage>) =>
  cloud.sql.exec('SELECT group_concat(id) AS ids FROM (SELECT id FROM note ORDER BY id)').toArray()[0]?.ids;

test('push batch reaching workload cap: stops after the cap-reaching write, confirms executed mutations in poke, and remaining writes succeed on subsequent push', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note], { pushRows: 4 });
  const poke = space.push([put(1), put(2, 'n2', 'm2'), put(3), put(4)]);
  expect(poke?.lmids).toEqual({ c1: 1, c2: 1 });
  expect(notes(cloud)).toBe('m2,n1,n2');
  expect(space.push([put(3), put(4)])?.lmids).toEqual({ c3: 1, c4: 1 });
  expect(notes(cloud)).toBe('m2,n1,n2,n3,n4');
});

test('a run of writes starting after other writes of the push changes no more rows than its budget has left', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note], { pushRows: 4 });
  // The first write bills 3 of the 4 rows, leaving the run of c9 room for one write.
  const run = [1, 2, 3].map((id): Mutation => ({ client: 'c9', id, changes: [{ op: 'put', table: 'note', row: { id: `r${id}` } }] }));
  expect(space.push([put(1), ...run])?.lmids).toEqual({ c1: 1, c9: 1 });
  expect(notes(cloud)).toBe('n1,r1');
});

test('non-executable held write (rolled back but written rows counted) counts toward workload: holds write, advances lmid, and stops after it', () => {
  const cloud = cloudStorage(createNote);
  const space = new Space(cloud, [note], { pushRows: 2 });
  const broken: Mutation = {
    client: 'c1',
    id: 1,
    changes: [
      { op: 'put', table: 'note', row: { id: 'a' } },
      { op: 'put', table: 'note', row: { id: 'b' } },
      { op: 'put', table: 'nowhere', row: { id: 'c' } },
    ],
  };
  const poke = space.push([broken, put(2)]);
  expect(poke?.lmids).toEqual({ c1: 1 });
  expect(poke?.held).toEqual([expect.objectContaining({ client: 'c1', id: 1 })]);
  expect(notes(cloud)).toBeNull();
});

/** A space with one connected device whose write quota holds `burst` rows and refills none, `pushRows` rows a push, with real time stopped. */
function quoted(burst: number, pushRows?: number) {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const cloud = cloudStorage(createNote);
  const end = new RecordingSocket();
  const sockets = { acceptWebSocket: () => undefined, getWebSockets: () => [end] };
  const space = new Space(cloud, [note], pushRows === undefined ? {} : { pushRows });
  const server = new Server(sockets, space, undefined, undefined, { quota: { rate: 0.001, burst } });
  return { cloud, end, server, push: (...writes: Mutation[]) => server.receive(end, JSON.stringify(writes)) };
}

test('write quota consumes tokens only for executed mutations: batch executing only a prefix preserves quota for remaining mutations', () => {
  const { cloud, end, push } = quoted(3, 1);
  push(put(1), put(2), put(3));
  expect(notes(cloud)).toBe('n1');
  push(put(2), put(3));
  expect(end.closed).toEqual([]);
  expect(notes(cloud)).toBe('n1,n2');
});

test('write quota charges a write once: a device sending it again, having missed its confirmation, uses no tokens and needs none', () => {
  const { cloud, end, push } = quoted(5);
  const first = put(1, 'a', 'b', 'c');
  push(first);
  // Two tokens are left: the batch holds four rows, one of them not executed yet
  push(first, put(2));
  push(first);
  push(first, put(3));
  expect(end.closed).toEqual([]);
  expect(notes(cloud)).toBe('a,b,c,n2,n3');
  push(put(4));
  expect(end.closed).toEqual([1013]);

  // A write of more rows than the quota ever holds leaves it owing one
  const owing = quoted(2);
  owing.push(first);
  owing.push(first);
  expect(owing.end.closed).toEqual([]);
  owing.push(put(2));
  expect(owing.end.closed).toEqual([1013]);
});

test('write quota charges the writes a push committed before it failed, once, when the device sends them all again', () => {
  const { cloud, end, server, push } = quoted(6);
  const writes = [1, 2, 3, 4].map((n) => put(n));
  const { exec } = cloud.sql;
  let inserts = 0;
  const failing = vi.spyOn(cloud.sql, 'exec').mockImplementation((sql, ...params) => {
    if (/^insert into "?note/i.test(sql.trim()) && ++inserts === 4) throw new Error('disk I/O error: SQLITE_IOERR');
    return exec.call(cloud.sql, sql, ...params);
  });
  expect(() => push(...writes)).toThrow('SQLITE_IOERR');
  failing.mockRestore();
  expect(notes(cloud)).toBe('n1,n2,n3');
  const again = new RecordingSocket();
  const resend = (...sent: Mutation[]) => server.receive(again, JSON.stringify(sent));
  resend(...writes);
  expect(notes(cloud)).toBe('n1,n2,n3,n4');
  // Four of six tokens are used
  resend(put(5, 'n5', 'n6'));
  expect(again.closed).toEqual([]);
  resend(put(7));
  expect([end.closed, again.closed]).toEqual([[1011], [1013]]);
});
