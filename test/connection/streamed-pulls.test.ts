import { drizzle } from 'drizzle-orm/durable-sqlite';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { streamAnswers } from '../../src/cloud/limits.ts';
import { Server } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import { continued, type PullRequest, parsePullBody, parsePullRequest } from '../../src/protocol/pull-url.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { Device } from '../support/test-device.ts';
import { flush } from '../support/test-drive.ts';
import { captureReported } from '../support/test-errors.ts';
import { framedResponse } from '../support/test-requests.ts';
import { cloudStorage, deviceStorage, failOnce, injectedError } from '../support/test-storage.ts';
import { Connection } from '../support/test-sync.ts';

// A device reads the answers of a streamed pull from the one response, sending a pull of its own only where the stream ends.

const note = sqliteTable('note', { id: text().primaryKey(), text: text() });
const create = 'CREATE TABLE note (id TEXT PRIMARY KEY, text TEXT)';
const url = 'https://sync.test/space';

/**
 * A device pulling `rows` notes, a chunk each, from a cloud streaming its answers; returns the pulls sent and whether each was aborted.
 * `sending` runs as each pull is sent.
 */
async function pulled(
  rows: number,
  sending: (storage: ReturnType<typeof deviceStorage>, sent: number, device: Device) => void = () => undefined,
  respond: (answers: string[]) => Response = (answers) => framedResponse(...answers),
  options: ConstructorParameters<typeof Device>[2] = {},
) {
  const space = new Space(cloudStorage(create), [note]);
  space.mutate((tx) => {
    for (let id = 0; id < rows; id++) tx.insert(note, { id: `n${String(id).padStart(3, '0')}`, text: 'x'.repeat(50) });
  });
  const server = new Server({ acceptWebSocket: () => undefined, getWebSockets: () => [] }, space, 60);
  const storage = deviceStorage(create);
  const device = new Device(storage, [note], options);
  const sent: PullRequest[] = [];
  const signals: AbortSignal[] = [];
  const connection = new Connection(device.private, {
    url,
    token: async () => 'valid',
    socket: () => ({ close: () => undefined }) as unknown as WebSocket,
    fetch: async (_, init) => {
      const request = parsePullBody(init.body ?? '');
      sent.push(request);
      signals.push(init.signal as AbortSignal);
      sending(storage, sent.length, device);
      return respond([...server.pulls(request, Number.MAX_SAFE_INTEGER)]);
    },
    // Retries at once, ignoring backoff
    schedule: (run) => {
      const timer = setTimeout(run, 0);
      return () => clearTimeout(timer);
    },
  });
  connection.start();
  for (let step = 0; step < 200 && device.private.cookie()?.version !== space.head().version; step += 1) await flush();
  const aborted = signals.map((signal) => signal.aborted);
  connection.stop();
  // Notes the cloud holds, apart from any the device wrote itself
  expect(
    drizzle(storage)
      .select()
      .from(note)
      .all()
      .filter(({ id }) => id.startsWith('n')),
  ).toHaveLength(rows);
  return { sent, aborted };
}

test('a stream cut by its budget is read through, and the device resumes from its last cursor with one pull', async () => {
  const { sent, aborted } = await pulled(streamAnswers + 5);
  expect(sent).toHaveLength(2);
  expect(sent[1]?.cursor).toEqual(expect.any(String));
  // The stream ends at its budget; the last answer closes its response
  expect(aborted).toEqual([false, true]);
});

test('a read failing as the device builds the pull an open stream would answer closes the stream; the pull is sent again', async () => {
  const reported = captureReported();
  // The first pull is built before it is sent; the fault hits the next one, built from the first answer
  const { sent, aborted } = await pulled(5, (storage, count) => count === 1 && failOnce(storage, 'SELECT client FROM _syncline_pending'));
  expect(sent.map(({ cursor }) => cursor === undefined)).toEqual([true, false]);
  expect([aborted, reported]).toEqual([[true, true], [expect.stringMatching(injectedError)]]);
});

test('a local write made while a stream is open changes the pull the device sends next: it closes the stream and sends that pull', async () => {
  // A new device verifies its data at once, asking for a checksum while idle; a pending write leaves it busy, so its next pull asks none
  const write = (_: unknown, count: number, device: Device) =>
    count === 1 && device.write(async (execute) => execute("INSERT INTO note (id, text) VALUES ('local', 'mine')", []));
  const { sent, aborted } = await pulled(5, write, undefined, { checksum: {} });
  expect(sent.map(({ cursor, checksum }) => [cursor === undefined, checksum === undefined])).toEqual([
    [true, false],
    [false, true],
  ]);
  expect(aborted).toEqual([true, true]);
});

test('a successful response that is not frames holds one answer: the device sends the pull an intermediate chunk leads to', async () => {
  const { sent } = await pulled(5, undefined, ([first]) => new Response(first, { headers: { 'Content-Type': 'application/json' } }));
  expect(sent.map(({ cursor }) => cursor === undefined)).toEqual([true, false, false, false, false]);
});

test('a device reads a shared pull through as the entry chains it, sending one pull for a full pull of many chunks', async () => {
  const space = new Space(cloudStorage(create), [note], { shared: { buckets: { all: { note: {} } } } });
  space.mutate((tx) => {
    for (let id = 0; id < 6; id++) tx.upsert(note, { id: `n${id}`, text: 'x' });
  });
  const everything = subscribed(['all']);
  const storage = deviceStorage(create);
  const sent: string[] = [];
  let answered = 0;
  const connection = new Connection(new Device(storage, []).shared('cabinet', [note]), {
    url,
    token: async () => 'valid',
    socket: () => ({ close: () => undefined }) as unknown as WebSocket,
    fetch: async (target) => {
      sent.push(target);
      // As the entry chains them: each intermediate chunk followed by the answer to the pull it leads to
      const answers: string[] = [];
      for (let request: PullRequest | undefined = parsePullRequest(new URL(target)); request; ) {
        const chunk = space.pullShared(request, everything, 60);
        answers.push(JSON.stringify(chunk));
        request = 'next' in chunk && !('cookie' in chunk) ? continued(request, chunk.next) : undefined;
      }
      answered += answers.length;
      return framedResponse(...answers);
    },
    schedule: () => () => undefined,
  });
  connection.start();
  for (let step = 0; step < 200 && connection.status().hasSynced !== true; step += 1) await flush();
  connection.stop();
  expect(drizzle(storage).select().from(note).all()).toHaveLength(6);
  expect(sent).toHaveLength(1);
  expect(answered).toBeGreaterThan(2);
});

test('a successful status other than 200 is a failed pull, however it reads: the device pulls again from where it was', async () => {
  let responses = 0;
  const { sent } = await pulled(5, undefined, (answers) => {
    responses += 1;
    return responses === 1 ? new Response(answers[0], { status: 203 }) : framedResponse(...answers);
  });
  expect(sent[1]?.cursor).toBeUndefined();
});
