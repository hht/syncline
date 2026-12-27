// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { random } from '../support/test-random.ts';
import { failing } from './test-retries.ts';

// Verifies when a failing useQuery whose runs take time shows its error or its rows, on a clock the tests move: a write's run can be
// under way when a retry is due.

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test.for([
  { takes: 1000, written: 1950, healthyFrom: 10_500 },
  { takes: 2000, written: 2950, healthyFrom: 12_500 },
  { takes: 5000, written: 5950, healthyFrom: 25_000 },
])('a write whose run of $takes ms fails past the time of a retry uses none up, so the last one still finds the rows', async (each) => {
  const { until, write, firstError, rendered } = await failing({ takes: each.takes, healthy: (at) => at > each.healthyFrom });
  await until(40_000, (at) => (at === each.written ? write() : undefined));
  expect([firstError(), rendered.text()]).toEqual([undefined, 'success']);
  rendered.unmount();
});

test('a retry missed while the retry of a write was under way is made up for a second later, not after the next longer delay', async () => {
  const { until, write, firstError, rendered } = await failing({ takes: 100 });
  // The last retry is due at 7.3 seconds; the write at 4.1 has retries of its own, its second starting just before and ending at 7.4
  await until(20_000, (at) => (at === 4100 ? write() : undefined));
  expect(firstError()).toBeGreaterThanOrEqual(7390);
  expect(firstError()).toBeLessThanOrEqual(8600);
  rendered.unmount();
});

test('with runs that take time and writes at any time, the error shows no earlier than without writes, and shows once they stop', async () => {
  const next = random(5);
  for (let round = 0; round < 40; round += 1) {
    const takes = 50 + Math.floor(next() * 1500);
    const { until, write, firstError, rendered } = await failing({ takes });
    // The first run, then three retries after 1, 2, and 4 seconds
    const alone = 7000 + 4 * takes;
    for (let time = 0; time < alone; ) {
      time += 50 + Math.floor(next() * 3000);
      await until(time);
      if (time < alone) await write();
    }
    await until(alone * 3 + 10_000);
    expect(firstError()).toBeGreaterThanOrEqual(alone - 10);
    rendered.unmount();
  }
});
