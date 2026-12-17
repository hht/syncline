import { expect, test } from 'vitest';
import { flush } from '../support/test-drive.ts';
import { eachHostile } from '../support/test-hostile.ts';
import { closed, type FakeWorker, open, opened, worker } from '../support/test-web.ts';

// What the web client posts the Worker for an instance, and how a broken Worker fails the calls in flight.

test('opening names the database to the Worker, and closing asks it to keep the file', async () => {
  const { space, instance } = await opened();
  expect(worker().last('open').call).toMatchObject({ type: 'open', name: 'web-test' });
  const closing = space.close();
  expect(worker().last('close').call).toMatchObject({ type: 'close', name: 'web-test', remove: false });
  await closed(instance, closing);
});

test.each([
  {
    failure: 'a Worker error naming its cause',
    fail: (failed: FakeWorker) => failed.onerror?.({ message: 'boom' }),
    message: 'Syncline worker error: boom',
  },
  {
    failure: 'a Worker error naming none',
    fail: (failed: FakeWorker) => failed.onerror?.({ message: '' }),
    message: 'Syncline worker error: failed to load',
  },
  {
    failure: 'a message the page cannot read',
    fail: (failed: FakeWorker) => failed.onmessageerror?.(),
    message: 'Failed to deserialize message from Syncline worker',
  },
])('$failure fails calls in flight with an error saying so', async ({ fail, message }) => {
  const space = open(async () => 'valid');
  const reading = space.waitForReady().catch((error: Error) => error.message);
  fail(worker());
  expect(await reading).toBe(message);
});

test('a Worker breaking again fails only the instances opened since: one it already failed keeps its first error', async () => {
  const { space } = await opened();
  worker().onerror?.({ message: 'first' });
  await opened();
  worker().onerror?.({ message: 'second' });
  expect(space.status().downloadError?.message).toBe('Syncline worker error: first');
});

/** Opens with token, asks the page for a token as the Worker does, and returns the call the page answers with. */
async function answered(token: () => Promise<string>) {
  open(token);
  const { instance } = worker().last('open');
  worker().deliver(instance, { type: 'token', request: 7, channel: '' });
  await flush();
  const { instance: to, call } = worker().last('token');
  expect(to).toBe(instance);
  return call;
}

test.each([
  { thrown: 'an Error', error: new Error('Not signed in') },
  { thrown: 'a non-Error value', error: 'Not signed in' },
])('relays a synchronous token() throw of $thrown back to Worker as error text so Worker does not stall', async ({ error }) => {
  const call = await answered(() => {
    throw error;
  });
  expect(call).toEqual({ type: 'token', request: 7, error: 'Not signed in' });
});

/** What every token() refusal says: the rule, and the type of what was given, never the token itself. */
const refusal = (got: string) =>
  `token() must resolve to non-empty text of ASCII characters 0x20 to 0x7E without a leading or trailing space, got ${got}`;

test.each([
  { value: 42, got: 'number' },
  { value: Number.NaN, got: 'number' },
  { value: undefined, got: 'undefined' },
  { value: null, got: 'null' },
  { value: Object.create(null), got: 'object' },
  {
    value: {
      get [Symbol.toStringTag]() {
        throw new Error('tag');
      },
    },
    got: 'object',
  },
])('token() resolving to a $got answers the Worker at once with an error, not after the 30-second wait', async ({ value, got }) => {
  expect(await answered(async () => value as string)).toEqual({ type: 'token', request: 7, error: refusal(got) });
});

test('token() text an HTTP header carries unchanged is passed on as given; other text is refused at once without showing it', async () => {
  // A native HTTP pull refuses a header holding a control character or non-ASCII before sending it, and Fetch trims leading and
  // trailing spaces and tabs, so such a token would never complete a first sync on native or would reach verify changed.
  const edges = ['t', 'eyJ.x.y', 'std/b64+x=, y', 'a b', '~', '!', ' ', '  ', ' a', 'a ', '\ta', 'a\t', '\ra', 'a\r', '\na', 'a\n'];
  edges.push('a\tb', 'a\rb', 'a\nb', 'a\r\nb', 'a\0b', 'a\x7Fb', 'a\x1Fb', 'é', 'aéb', 'a\u00A0b', '\uFEFFa', '😀', 'a\uD800b');
  await eachHostile(edges, async (value) => {
    const call = await answered(async () => value as string);
    // The rule restated character by character, independent of the implementation's pattern: non-empty, every code unit printable
    // ASCII, and no space at either end.
    const codes = typeof value === 'string' ? [...value].map((character) => character.charCodeAt(0)) : [];
    const carried =
      typeof value === 'string' &&
      [...value].every((character) => character.length === 1) &&
      codes.length > 0 &&
      codes.every((code) => code >= 0x20 && code <= 0x7e) &&
      codes[0] !== 0x20 &&
      codes.at(-1) !== 0x20;
    expect(call).toEqual(
      carried
        ? { type: 'token', request: 7, token: value }
        : { type: 'token', request: 7, error: refusal(value === null ? 'null' : typeof value) },
    );
  });
});

test('a database that could not open closes itself, as on native, so it stops receiving and a later close() by the app resolves', async () => {
  const space = open(async () => 'valid');
  const { instance, call } = worker().last('open');
  worker().deliver(instance, { type: 'reply', id: call.id ?? -1, error: { message: 'PendingWritesError' } });
  await flush();
  const close = worker().last('close');
  expect([close.instance, close.call]).toEqual([instance, expect.objectContaining({ type: 'close', remove: false })]);
  await closed(instance, space.close());
  const seen: string[] = [];
  space.onChange(() => seen.push('change'));
  worker().deliver(instance, { type: 'changed', tables: ['note'] });
  expect(seen).toEqual([]);
});
