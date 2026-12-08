import { exports } from 'cloudflare:workers';
import { afterAll, expect, test, vi } from 'vitest';
import { streamAnswers } from '../../src/cloud/limits.ts';
import { nextHeader } from '../../src/cloudflare/shared-forward.ts';
import { frame, framesType, unframe } from '../../src/protocol/frames.ts';
import { type Chunk, chunkLimit } from '../../src/protocol/messages.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { cabinet, fannedOut, forwarded, pullAll, token, url } from '../worker/test-shared.ts';
import { answersOf } from '../worker/test-space.ts';

// The entry Worker chains a shared pull's chunks into one response: after each intermediate chunk, the answer to the pull the device
// sends next, fetched through the cache as the device would fetch it.

afterAll(() => fannedOut('cabinet'));

/** The number a test chunk carries in its cursor, `c<n>`: 0 for a pull without one. */
const numberOf = (request: Request) => Number(new URL(request.url).searchParams.get('cursor')?.slice(1) ?? 0);

/** A chunk answering `request` as one frame holding `{ at: n }`, leading to cursor `c<n + 1>` unless `final`. */
async function chunkAnswer(request: Request, final = false, body?: ReadableStream<Uint8Array>) {
  const at = numberOf(request);
  const bytes = await frame(JSON.stringify({ at }));
  // A cached copy names its length, as a body of known bytes does
  const length = body ? {} : { 'Content-Length': String(bytes.length) };
  return new Response(body ?? bytes, {
    headers: { 'Content-Type': framesType, ...length, ...(!final && { [nextHeader]: `c${at + 1}` }) },
  });
}

test('a pull streams on with the answers to the pulls the device sends next, each fetched as the device would fetch it, up to the budget', async () => {
  // A floor only starts a pull: the pulls that follow drop it, as the device's do
  const target = pullURL(url, { cookie: null, atLeast: 5 });
  const { response, seen } = await forwarded(target, {}, 'GET', (request) => chunkAnswer(request));
  // The first chunk's length is not the stream's
  // The cursor the space names for the entry Worker stays with it
  const headers = ['Content-Type', 'Cache-Control', 'Content-Length', nextHeader].map((name) => response.headers.get(name));
  expect([response.status, ...headers]).toEqual([200, framesType, 'no-store', null, null]);
  const numbers = [...Array(streamAnswers).keys()];
  expect(await answersOf(response)).toEqual(numbers.map((at) => ({ at })));
  expect(seen.map((request) => request.url)).toEqual([
    target,
    ...numbers.slice(1).map((at) => pullURL(url, { cookie: null, cursor: `c${at}` })),
  ]);
  const { response: final } = await forwarded(target, {}, 'GET', (request) => chunkAnswer(request, numberOf(request) === 2));
  expect(await answersOf(final)).toEqual([{ at: 0 }, { at: 1 }, { at: 2 }]);
});

test('a stream ends between answers when a pull it chains fails, is refused, or is not frames, leaving the device to send that pull', async () => {
  const target = pullURL(url, { cookie: null });
  for (const failed of [
    async () => {
      throw new Error('subrequest failed');
    },
    async () => new Response(null, { status: 500 }),
    async () => new Response('<!DOCTYPE html>', { headers: { 'Content-Type': 'text/html' } }),
    // One whose body broke before it is let go of
    async () =>
      new Response(new ReadableStream({ start: (controller) => controller.error(new Error('connection reset')) }), { status: 502 }),
  ]) {
    const { response } = await forwarded(target, {}, 'GET', (request) => (numberOf(request) === 0 ? chunkAnswer(request) : failed()));
    expect(await answersOf(response)).toEqual([{ at: 0 }]);
  }
});

test('a stream whose token expires ends between answers, fetching no answer after', async () => {
  const expiresAt = Date.now() + 1000;
  const target = pullURL(url, { cookie: null });
  const { response, seen } = await forwarded(target, {}, 'GET', (request) => chunkAnswer(request), expiresAt);
  const answers = unframe(response.body as ReadableStream<Uint8Array>)[Symbol.asyncIterator]();
  const first = await answers.next();
  await new Promise((resolve) => setTimeout(resolve, expiresAt - Date.now() + 50));
  const rest: unknown[] = [];
  for (let next = await answers.next(); !next.done; next = await answers.next()) rest.push(JSON.parse(next.value));
  // The answer fetched ahead was fetched before the token expired
  expect([JSON.parse(first.value as string), ...rest]).toEqual([{ at: 0 }, { at: 1 }]);
  expect(seen).toHaveLength(2);
});

/**
 * A stream whose answers each arrive without their frame's last byte, recording which are cancelled; the first breaks at once if
 * `broken`, or when `breakFirst` is called.
 */
async function held(broken = false) {
  const cancelled: number[] = [];
  let breakFirst: () => void = () => undefined;
  const { response } = await forwarded(pullURL(url, { cookie: null }), {}, 'GET', async (request) => {
    const at = numberOf(request);
    const bytes = await frame(JSON.stringify({ at }));
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(bytes.slice(0, -1));
        if (at === 0) breakFirst = () => controller.error(new Error('connection reset'));
        if (broken) breakFirst();
      },
      cancel: () => {
        cancelled.push(at);
      },
    });
    return chunkAnswer(request, false, body);
  });
  return { reader: (response.body as ReadableStream<Uint8Array>).getReader(), cancelled, breakFirst: () => breakFirst() };
}

test('a device letting go of a stream cancels the answer it was reading and the one fetched ahead of it', async () => {
  const { reader, cancelled } = await held();
  await reader.read();
  await reader.cancel();
  await vi.waitFor(() => expect(cancelled.sort()).toEqual([0, 1]));
});

test('a device letting go of a stream whose answer broke unread still cancels the one fetched ahead of it', async () => {
  const { reader, cancelled, breakFirst } = await held();
  await reader.read();
  breakFirst();
  await reader.cancel();
  await vi.waitFor(() => expect(cancelled).toEqual([1]));
});

test('an answer breaking as it is read breaks the stream and cancels the one fetched ahead of it', async () => {
  const { reader, cancelled } = await held(true);
  await expect(reader.read().then(() => reader.read())).rejects.toThrow('connection reset');
  await vi.waitFor(() => expect(cancelled).toEqual([1]));
});

test('a pull through the entry streams the chunks a device pulling one at a time receives, the space naming the cursor each leads to', async () => {
  // Keys a header cannot carry as they are, as a cursor holds the key a chunk stopped at
  for (const id of ['s1 \u9879\u76ee', 's2 %zz', 's3 \u{1F600}', 's4 é ', 's5\t']) await cabinet().publish(id, 'x'.repeat(chunkLimit / 2));
  const chunks = await pullAll('admin');
  expect(chunks.length).toBeGreaterThan(2);
  const intermediate = chunks.slice(0, -1).map(({ chunk }) => encodeURIComponent((chunk as Chunk).next));
  expect(chunks.map(({ next }) => next)).toEqual([...intermediate, null]);
  const streamed = await exports.default.fetch(pullURL(url, { cookie: null }), { headers: { Authorization: `Bearer ${token('admin')}` } });
  expect(await answersOf(streamed)).toEqual(chunks.map(({ chunk }) => chunk));
});
