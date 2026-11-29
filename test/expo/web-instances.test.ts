import { expect, test } from 'vitest';
import { flush } from '../support/test-drive.ts';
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
  { value: 'a\uD800b', got: 'string' },
])(
  'token() resolving to a $got that is not well-formed text answers the Worker at once with an error, not after the 30-second wait',
  async ({ value, got }) => {
    const error = `token() must resolve to text without a lone surrogate, got ${got}`;
    expect(await answered(async () => value as string)).toEqual({ type: 'token', request: 7, error });
  },
);

test('token() resolving to text, empty or holding a NUL, is passed on as given', async () => {
  for (const token of ['', 'a\0b', 'eyJ.x.y']) expect(await answered(async () => token)).toEqual({ type: 'token', request: 7, token });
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
