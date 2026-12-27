import { expect, test, vi } from 'vitest';
import { frame, framesType } from '../../src/protocol/frames.ts';
import { flush } from '../support/test-drive.ts';
import { shell, streamed, timers } from './test-shell.ts';

// A successful response hands over one answer at a time, as the core reads them, then its end; anything but frames is handed over whole.

test('streaming response resets inactivity timer on each received chunk and hands over its answer without lingering timers', async () => {
  const { armed, schedule } = timers();
  const { response, push } = streamed();
  const { received } = shell(async () => response, schedule);
  const bytes = await frame('{"patch":[]}');
  // Each chunk replaces the armed timer with a fresh one.
  let before = [...armed];
  await push(bytes.slice(0, 10));
  expect(armed.size).toBe(1);
  expect([...armed]).not.toEqual(before);
  before = [...armed];
  await push(bytes.slice(10));
  // Decompressing takes the runtime's own time
  await vi.waitFor(() => expect(received).toEqual([{ type: 'response', request: 1, status: 200, body: '{"patch":[]}' }]));
  // The response stays open, waiting for no data until the core reads on
  expect(armed.size).toBe(0);
});

test('the core reads each further answer when it asks, then the end of the response, and a failed status hands over its body', async () => {
  const { schedule } = timers();
  const { response, push, close } = streamed();
  const { received, send } = shell(async () => response, schedule);
  await push(await frame('{"first":1}'));
  await push(await frame('{"second":2}'));
  await vi.waitFor(() => expect(received).toEqual([{ type: 'response', request: 1, status: 200, body: '{"first":1}' }]));
  send({ type: 'more' });
  await vi.waitFor(() => expect(received).toHaveLength(2));
  await close();
  send({ type: 'more' });
  await vi.waitFor(() => expect(received).toHaveLength(3));
  // A read after the end is for a request let go
  send({ type: 'more' });
  await flush();
  expect(received.slice(1)).toEqual([
    { type: 'response', request: 1, status: 200, body: '{"second":2}' },
    { type: 'ended', request: 1 },
  ]);

  const failed = shell(async () => new Response('6', { status: 409 }), schedule);
  await flush();
  expect(failed.received).toEqual([{ type: 'response', request: 1, status: 409, body: '6' }]);
});

test('a successful response that is not frames, as a sign-in form some proxy answers with, is handed over whole as its one answer', async () => {
  const { schedule } = timers();
  const html = '<!DOCTYPE html><html></html>';
  const { received, send } = shell(async () => new Response(html, { headers: { 'Content-Type': 'text/html' } }), schedule);
  await flush();
  send({ type: 'more' });
  await flush();
  expect(received).toEqual([
    { type: 'response', request: 1, status: 200, body: html },
    { type: 'ended', request: 1 },
  ]);
});

test('frames that break are a failed request', async () => {
  const { schedule } = timers();
  const broken = new Response(new Uint8Array([0, 0, 0, 3, 1, 2, 3]), { headers: { 'Content-Type': framesType } });
  const { received } = shell(async () => broken, schedule);
  await vi.waitFor(() => expect(received).toEqual([{ type: 'failed', id: 1, error: expect.any(String) }]));
});

test('a body that is not frames is refused once it passes the most bytes an answer holds, without reading the rest', async () => {
  const { armed, schedule } = timers();
  const piece = new Uint8Array(2 ** 20).fill(97);
  for (const status of [200, 500]) {
    let pieces = 0;
    const cancelled = vi.fn();
    const endless = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          pieces += 1;
          controller.enqueue(piece);
        },
        cancel: cancelled,
      },
      { highWaterMark: 0 },
    );
    const { received } = shell(async () => new Response(endless, { status, headers: { 'Content-Type': 'text/html' } }), schedule);
    await vi.waitFor(() => expect(received).toEqual([{ type: 'failed', id: 1, error: 'response body exceeds 33554432 bytes' }]));
    expect([pieces, cancelled.mock.calls.length, armed.size]).toEqual([33, 1, 0]);
  }
});

test('a body of exactly the most bytes an answer holds is handed over', async () => {
  const { schedule } = timers();
  const text = 'a'.repeat(32 * 2 ** 20);
  const { received } = shell(async () => new Response(text, { status: 500 }), schedule);
  await vi.waitFor(() => expect(received).toHaveLength(1));
  expect(received).toEqual([{ type: 'response', request: 1, status: 500, body: text }]);
});
