// @vitest-environment happy-dom
import { QueryClient } from '@tanstack/react-query';
import fc from 'fast-check';
import { createElement } from 'react';
import { expect, test, vi } from 'vitest';
import { useQuery } from '../../src/react/index.ts';
import { type Failing, failed } from '../../src/react/retries.ts';
import { lean } from '../support/test-lean.ts';
import { workbook } from '../support/test-schema.ts';
import { open, render } from './test-react.ts';

// Holds the retries of useQuery to their Lean definition (proofs/Spec/Retries.lean), whose theorems say when a failing query runs again
// and shows its error: the pure function alone, then the hook with the real TanStack Query, writes, and a database.

const delayOf = (delays: number[]) => (retries: number) => delays[retries] ?? delays.at(-1) ?? 0;

test('failed answers as its Lean definition does', () => {
  const time = fc.nat(100);
  const standing: fc.Arbitrary<Failing> = fc.record({ used: fc.nat(5), due: time, own: fc.nat(5), ownDue: time, next: time });
  const input = fc.record({
    delays: fc.array(fc.nat(50), { minLength: 1, maxLength: 6 }),
    last: fc.option(standing),
    count: fc.nat(4),
    started: time,
    takes: fc.nat(30),
  });
  const inputs = fc.sample(input, { numRuns: 20_000, seed: 1 }).map(({ takes, ...each }) => ({ ...each, now: each.started + takes }));
  expect(inputs.map(({ delays, last, count, started, now }) => failed(last ?? undefined, count, started, now, delayOf(delays)))).toEqual(
    lean('failed', inputs),
  );
});

type Script = { delays: number[]; limit: number; broken: [number, number][]; events: [number, 'change' | 'again'][]; stop: number };

function Status() {
  return useQuery((db) => db.select().from(workbook)).status;
}

/** When a useQuery runs over a script, each with whether it then shows rows, an error, or goes on failing. */
async function played({ delays, limit, broken, events, stop }: Script) {
  let from: number | undefined;
  // Times count from the first run, which React starts some time after rendering
  const at = () => {
    from ??= Date.now();
    return Date.now() - from;
  };
  const runs: [number, 'rows' | 'error' | 'failing'][] = [];
  const sync = open('app', () => {
    const fails = broken.some(([start, end]) => start <= at() && at() < end);
    runs.push([at(), fails ? 'failing' : 'rows']);
    if (fails) throw new Error('engine failed');
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: limit, retryDelay: delayOf(delays) } } });
  client.getQueryCache().subscribe((event) => {
    const last = runs.at(-1);
    if (last && event.type === 'updated' && event.action.type === 'error') last[1] = 'error';
  });
  const rendered = render(client, sync, createElement(Status));
  const until = (time: number) => vi.advanceTimersByTimeAsync(time - at());
  while (runs.length === 0) await vi.advanceTimersByTimeAsync(1);
  let written = 0;
  for (const [time, event] of events) {
    await until(time);
    written += 1;
    if (event === 'change') await sync.write((tx) => tx.insert(workbook).values({ id: `w${written}` }));
    else void client.resetQueries();
    await until(time);
  }
  await until(stop - 1);
  rendered.unmount();
  client.clear();
  return runs;
}

test('useQuery runs and shows its error at the times its Lean definition does, whatever writes and resets come', async () => {
  vi.useFakeTimers();
  try {
    const time = fc.integer({ min: 1, max: 12_000 });
    const script: fc.Arbitrary<Script> = fc.record({
      delays: fc.constantFrom([1000, 2000, 4000, 8000], [100], [500, 100, 900], [1], [3000, 1]),
      limit: fc.constantFrom(0, 1, 3, 3, 5),
      broken: fc.array(
        fc.tuple(fc.constantFrom(0, 0, 500, 3000), time).map(([start, length]): [number, number] => [start, start + length]),
        { minLength: 1, maxLength: 3 },
      ),
      events: fc
        .uniqueArray(fc.tuple(time, fc.constantFrom<'change' | 'again'>('change', 'change', 'change', 'again')), {
          selector: ([at]) => at,
          maxLength: 12,
        })
        .map((events) => events.sort(([a], [b]) => a - b)),
      stop: fc.constant(20_000),
    });
    const scripts = fc.sample(script, { numRuns: Number(process.env.RUNS ?? 150), seed: Number(process.env.SEED ?? 2) });
    const expected = lean('play', scripts);
    for (const [index, each] of scripts.entries())
      expect({ script: each, runs: await played(each) }).toEqual({ script: each, runs: expected[index] });
  } finally {
    vi.useRealTimers();
  }
});
