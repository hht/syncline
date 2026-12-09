import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import { streamAnswers } from '../../src/cloud/limits.ts';
import { Server } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk, Poke } from '../../src/protocol/messages.ts';
import { continued, type PullRequest } from '../../src/protocol/pull-url.ts';
import { cloudStorage } from '../support/test-storage.ts';

// A streamed pull answers the pull, then after each intermediate chunk the pull the device would send next, until a final chunk or the
// stream's budget of answers: what a device reads from one response is what it would have got pulling chunk by chunk.

const note = sqliteTable('note', { id: text().primaryKey(), text: text() });

/** A server whose chunks hold about one row each, over `rows` notes. */
function served(rows: number) {
  const space = new Space(cloudStorage('CREATE TABLE note (id TEXT PRIMARY KEY, text TEXT)'), [note]);
  space.mutate((tx) => {
    for (let id = 0; id < rows; id++) tx.insert(note, { id: `n${String(id).padStart(3, '0')}`, text: 'x'.repeat(50) });
  });
  return new Server({ acceptWebSocket: () => undefined, getWebSockets: () => [] }, space, 60);
}

const parsed = (texts: Iterable<string>) => [...texts].map((text) => JSON.parse(text) as Poke | Chunk);

test('each answer of a stream is the chunk the pull continuing the one before gets, the last one final', () => {
  const server = served(5);
  const request: PullRequest = { cookie: null, refetch: true, clients: ['c1'] };
  const streamed = parsed(server.pulls(request, Number.MAX_SAFE_INTEGER));
  expect(streamed.length).toBeGreaterThan(2);
  expect('cookie' in (streamed.at(-1) as Poke)).toBe(true);
  // The same chunks, pulled one request at a time as before streaming, with the request a device sends after each
  const pulled: (Poke | Chunk)[] = [];
  for (let next: PullRequest | undefined = request; next; ) {
    const [chunk] = parsed([server.pulls(next, Number.MAX_SAFE_INTEGER).next().value as string]) as [Poke | Chunk];
    pulled.push(chunk);
    next = 'next' in chunk && !('cookie' in chunk) ? continued(next, chunk.next) : undefined;
  }
  expect(streamed).toEqual(pulled);
});

test('a stream ends after streamAnswers answers with an intermediate chunk, and its cursor resumes the pull to the end', () => {
  const server = served(streamAnswers + 10);
  const first = parsed(server.pulls({ cookie: null }, Number.MAX_SAFE_INTEGER));
  expect(first).toHaveLength(streamAnswers);
  const last = first.at(-1) as Chunk;
  expect(last.next).toEqual(expect.any(String));
  const rest = parsed(server.pulls({ cookie: null, cursor: last.next }, Number.MAX_SAFE_INTEGER));
  expect('cookie' in (rest.at(-1) as Poke)).toBe(true);
  const ids = [...first, ...rest].flatMap(({ patch }) => patch.flatMap((op) => (op.op === 'put' ? [op.row.id] : [])));
  expect(new Set(ids).size).toBe(streamAnswers + 10);
});

test('an answer asked for once the token has expired is not given: the stream ends between answers', () => {
  const server = served(5);
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000 });
  try {
    const answers = server.pulls({ cookie: null }, 2_000);
    const read = [answers.next(), answers.next()].map(({ done }) => done);
    vi.setSystemTime(2_000);
    expect([...read, answers.next().done]).toEqual([false, false, true]);
  } finally {
    vi.useRealTimers();
  }
});

// The device's Target::continued is held to the same request in and out: a device reads a streamed answer only when its own
// continuation is this one
test('the pull continuing a chunk resumes at its cursor and drops what only starts a pull', () => {
  const request: PullRequest = {
    cookie: { version: 3, nonce: 1 },
    refetch: true,
    ranges: [{ table: 'note' }],
    atLeast: 4,
    incarnation: 2,
    landed: 'sub',
    checksum: 'c',
    checksumRows: 10,
    clients: ['c1'],
    earliest: { c1: 2 },
  };
  expect(continued(request, 'at')).toEqual({
    cookie: { version: 3, nonce: 1 },
    cursor: 'at',
    landed: 'sub',
    checksum: 'c',
    checksumRows: 10,
    clients: ['c1'],
    earliest: { c1: 2 },
  });
});
