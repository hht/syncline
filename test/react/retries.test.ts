// @vitest-environment happy-dom
import { type DefaultOptions, focusManager, hashKey } from '@tanstack/react-query';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SynclinePause } from '../../src/react/index.ts';
import { render } from './test-react.ts';
import { failing, Status } from './test-retries.ts';

// Verifies when a failing useQuery runs again and shows its error, on a clock the tests move: as TanStack Query alone would without
// writes, whatever writes come. TanStack's defaults retry 1, 3, and 7 seconds after the first failure.

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

const settings: [string, NonNullable<DefaultOptions['queries']>, number][] = [
  ['unset', {}, 7000],
  ['1', { retry: 1 }, 1000],
  ['false', { retry: false }, 0],
  ['a function', { retry: (failures: number) => failures < 2 }, 3000],
  ['unset, with a delay of 500', { retryDelay: 500 }, 1500],
  ['unset, with the client hashing keys itself', { queryKeyHashFn: (key) => `app ${hashKey(key)}` }, 7000],
];

test.for(settings.flatMap(([name, queries, due]) => [undefined, 20, 300, 900].map((period) => ({ name, queries, due, period }))))(
  'with retry $name and a write every $period ms, a query that keeps failing shows its error once its last retry failed, $due ms after the first failure',
  async ({ queries, due, period }) => {
    const { until, every, firstError, rendered } = await failing({ queries });
    await until(due + 500, period === undefined ? undefined : every(period));
    expect(Math.abs((firstError() ?? Number.NaN) - due)).toBeLessThanOrEqual(30);
    rendered.unmount();
  },
);

test('a failure shorter than the retries shows no error, whatever writes come', async () => {
  for (const period of [20, 300, 900]) {
    const { until, every, shown, rendered } = await failing({ healthy: (at) => at > 6500 });
    await until(6400, every(period));
    await until(8000);
    expect(shown.map(([, status]) => status)).toEqual(['pending', 'success']);
    rendered.unmount();
  }
});

test('without writes, a query asks the delay of each retry once', async () => {
  const asked: number[] = [];
  const retryDelay = (failures: number) => {
    asked.push(failures);
    return 100 * asked.length;
  };
  const { until, runs, rendered } = await failing({ queries: { retryDelay } });
  await until(2000);
  expect(asked).toEqual([0, 1, 2, 3]);
  expect(runs.map((at) => Math.round(at / 100) * 100)).toEqual([0, 100, 300, 600]);
  rendered.unmount();
});

test('a query has every retry again once reset while it fails, and once its error showed', async () => {
  const { until, client, firstError, runs, rendered } = await failing();
  await until(6900);
  void client.resetQueries();
  await until(13_800);
  expect(firstError()).toBeUndefined();
  await until(14_000);
  expect(firstError()).toBeGreaterThanOrEqual(13_900);
  const before = runs.length;
  void client.refetchQueries();
  await until(22_000);
  expect(runs.length - before).toBe(4);
  rendered.unmount();
});

test('a query has every retry again once it ran, though writes cut the retries before', async () => {
  let healthy = false;
  const { until, every, client, runs, rendered } = await failing({ healthy: () => healthy });
  await until(2500, every(300));
  healthy = true;
  await until(3500, every(300));
  expect(rendered.text()).toBe('success');
  healthy = false;
  const before = runs.length;
  void client.resetQueries();
  await until(12_000);
  expect(runs.length - before).toBe(4);
  rendered.unmount();
});

test('a query written to while off screen or paused has every retry again when it is back', async () => {
  const { until, write, sync, runs, rendered } = await failing();
  await until(3500);
  rendered.show(sync, 'gone');
  await until(4000);
  await write();
  await until(30_000);
  const before = runs.length;
  rendered.show(sync, createElement(Status));
  await until(38_000);
  expect(runs.length - before).toBe(4);
  rendered.unmount();

  let healthy = true;
  const paused = await failing({ healthy: () => healthy });
  const show = (value: boolean) =>
    paused.rendered.show(paused.sync, createElement(SynclinePause, { paused: value }, createElement(Status)));
  show(false);
  await paused.until(100);
  healthy = false;
  await paused.write();
  await paused.until(3600);
  show(true);
  await paused.until(4000);
  await paused.write();
  await paused.until(30_000);
  const ran = paused.runs.length;
  show(false);
  await paused.until(38_000);
  expect(paused.runs.length - ran).toBe(4);
  paused.rendered.unmount();
});

/** What is done at which times to a query healthy from a time on, and when it then shows its rows. */
type Case = { of: string; takes?: number; healthyFrom: number; actions: [number, 'write' | 'reset' | 'remount'][]; rows: number };

test.for<Case>([
  { of: 'a reset while it fails', healthyFrom: 8500, actions: [[6900, 'reset']], rows: 9900 },
  {
    of: 'a write and a reset at once',
    healthyFrom: 8500,
    actions: [
      [6900, 'write'],
      [6900, 'reset'],
    ],
    rows: 9900,
  },
  {
    of: 'a reset cutting the run of a write',
    takes: 100,
    healthyFrom: 8500,
    actions: [
      [6900, 'write'],
      [6950, 'reset'],
    ],
    rows: 10_250,
  },
  {
    of: 'a write cutting the run of a reset',
    takes: 100,
    healthyFrom: 8500,
    actions: [
      [6900, 'reset'],
      [6950, 'write'],
    ],
    rows: 10_250,
  },
  {
    of: 'writes cutting each other after the error',
    takes: 100,
    healthyFrom: 10_500,
    actions: [
      [10_000, 'write'],
      [10_050, 'write'],
    ],
    rows: 11_300,
  },
  {
    of: 'a write cutting the run of a remount',
    takes: 100,
    healthyFrom: 30_500,
    actions: [
      [30_000, 'remount'],
      [30_050, 'write'],
    ],
    rows: 31_300,
  },
  { of: 'a write shortly before it can succeed', healthyFrom: 3200, actions: [[3100, 'write']], rows: 4100 },
  { of: 'a write, a retry failing before it can succeed', healthyFrom: 1200, actions: [[800, 'write']], rows: 1800 },
])('a query shows its rows as soon as TanStack alone would after $of', async ({ takes = 0, healthyFrom, actions, rows }) => {
  const { until, write, client, sync, rendered, shown } = await failing({ takes, healthy: (at) => at > healthyFrom });
  const act = {
    write,
    reset: () => void client.resetQueries(),
    remount: () => rendered.show(sync, createElement('p', null, createElement(Status))),
  };
  for (const [time, action] of actions) {
    await until(time);
    await act[action]();
  }
  await until(rows + 1000);
  const last = shown.at(-1);
  expect(last?.[1]).toBe('success');
  expect(Math.abs((last?.[0] ?? Number.NaN) - rows)).toBeLessThanOrEqual(150);
  rendered.unmount();
});

test('an app without focus shows no error while writes come, as TanStack holds retries back until it has focus', async () => {
  const { until, every, shown, rendered } = await failing({ healthy: (at) => at > 19_000 });
  await until(500);
  focusManager.setFocused(false);
  await until(20_000, every(500));
  focusManager.setFocused(true);
  await until(21_000);
  expect(shown.map(([, status]) => status)).toEqual(['pending', 'success']);
  rendered.unmount();
});

test.for([
  { of: 'gains', focusedFirst: false },
  { of: 'loses', focusedFirst: true },
])('a query whose app $of focus during the run of a write shows its error no earlier than its retries take', async ({ focusedFirst }) => {
  const { until, write, firstError, rendered } = await failing({ takes: 100 });
  await until(6000);
  focusManager.setFocused(focusedFirst);
  await until(6900);
  await write();
  await until(6950);
  focusManager.setFocused(!focusedFirst);
  await until(7300);
  const early = firstError();
  focusManager.setFocused(true);
  await until(16_000);
  // Focused at the write, it keeps its retries, the last due by 7.4 seconds; else the write starts them afresh
  if (!focusedFirst) expect(early).toBeUndefined();
  expect(firstError()).toBeGreaterThanOrEqual(focusedFirst ? 7390 : 13_900);
  rendered.unmount();
});

test('a clock set back while a query fails changes nothing', async () => {
  const { until, every, firstError, rendered } = await failing();
  await until(1500, every(300));
  vi.setSystemTime(Date.now() - 3_600_000);
  await until(7500, every(300));
  expect(Math.abs((firstError() ?? Number.NaN) - 7000)).toBeLessThanOrEqual(30);
  rendered.unmount();
});

test('two providers of one database on one client keep the retries of a query they both run again', async () => {
  const { until, every, sync, client, firstError, rendered } = await failing();
  const second = render(client, sync, createElement(Status));
  await until(7500, every(300));
  expect(Math.abs((firstError() ?? Number.NaN) - 7000)).toBeLessThanOrEqual(30);
  second.unmount();
  rendered.unmount();
});
