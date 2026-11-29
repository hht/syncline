import { expect, test } from 'vitest';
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
