import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { withTimeout } from '../../src/cloud/timeout.ts';

// A Durable Object holding a pending timer cannot hibernate and is billed for its duration, so a settled wait leaves no timer behind.
// @see https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test('work finishing in time settles as it did and leaves no timer, and work running past the time rejects with the message', async () => {
  await expect(withTimeout(Promise.resolve('done'), 60_000, 'late')).resolves.toBe('done');
  await expect(withTimeout(Promise.reject(new Error('failed')), 60_000, 'late')).rejects.toThrow('failed');
  expect(vi.getTimerCount()).toBe(0);
  const stalled = withTimeout(new Promise(() => undefined), 60_000, 'late');
  const outcome = expect(stalled).rejects.toThrow('late');
  await vi.advanceTimersByTimeAsync(60_000);
  await outcome;
  expect(vi.getTimerCount()).toBe(0);
});
