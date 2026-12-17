// @vitest-environment happy-dom
import { QueryClient } from '@tanstack/react-query';
import fc from 'fast-check';
import { expect, test, vi } from 'vitest';
import { invalidateOnChange, queryOptions } from '../../src/react/query-cache.ts';
import { workbook } from '../support/test-schema.ts';
import { holder, observe, open } from './test-react.ts';

// A query runs at most once at a time: calls arriving while it runs share one run starting after it, so changes never pile up runs.

/** A database whose queries can be held, counting the queries its engine runs. */
function counted() {
  const held = holder();
  const engine = { runs: 0 };
  const sync = open('app', () => {
    engine.runs += 1;
    return held.queried();
  });
  return { held, engine, sync };
}

test.each([
  { failing: 'in flight', fails: ['first'], fresh: ['second', 'third'] },
  { failing: 'the waiting calls share', fails: ['second', 'third'], fresh: ['first'] },
])(
  'calls while a query runs wait for one run starting after them; an error of the run $failing rejects only its calls',
  async ({ failing }) => {
    const { held, engine, sync } = counted();
    const { queryFn } = queryOptions(sync, sync.db.select({ id: workbook.id }).from(workbook));
    const reading = held.next();
    const first = queryFn();
    const release = await reading;
    await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
    const [second, third] = [queryFn(), queryFn()];
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(engine.runs).toBe(1);
    const waiting = held.next();
    const error = new Error('engine failed');
    release(failing === 'in flight' ? error : undefined);
    (await waiting)(failing === 'in flight' ? undefined : error);
    const outcomes = await Promise.allSettled([first, second, third]);
    const failed = outcomes.map((outcome) => outcome.status === 'rejected' && (outcome.reason as Error).cause === error);
    expect(failed).toEqual(failing === 'in flight' ? [true, false, false] : [false, true, true]);
    if (failing === 'in flight') expect(outcomes.slice(1)).toEqual(Array(2).fill({ status: 'fulfilled', value: [{ id: 'w1' }] }));
    else expect(outcomes[0]).toEqual({ status: 'fulfilled', value: [] });
    expect(engine.runs).toBe(2);
    // Settled, so the next call runs at once
    expect(await queryFn()).toEqual([{ id: 'w1' }]);
    expect(engine.runs).toBe(3);
  },
);

test('queries with the same SQL but other column names wait only for their own runs, not each other', async () => {
  const { held, engine, sync } = counted();
  const [named, renamed] = [sync.db.select({ id: workbook.id }).from(workbook), sync.db.select({ key: workbook.id }).from(workbook)];
  expect(named.toSQL()).toEqual(renamed.toSQL());
  const reading = held.next();
  const first = queryOptions(sync, named).queryFn();
  const release = await reading;
  expect(await queryOptions(sync, renamed).queryFn()).toEqual([]);
  expect(engine.runs).toBe(2);
  release();
  expect(await first).toEqual([]);
});

test('a slow query under a burst of changes runs at most twice once the changes stop, however many arrived while it ran', async () => {
  // The engine runs one query at a time, as the native and web cores do, each taking 25 ms.
  let engine = Promise.resolve();
  let [runs, queued, peak] = [0, 0, 0];
  const sync = open('app', () => {
    runs += 1;
    queued += 1;
    peak = Math.max(peak, queued);
    engine = engine
      .then(() => new Promise((resolve) => setTimeout(resolve, 25)))
      .then(() => {
        queued -= 1;
      });
    return engine;
  });
  const client = new QueryClient();
  const stop = invalidateOnChange(client, sync);
  const { results, unsubscribe } = observe(client, sync);
  await vi.waitFor(() => expect(results).toEqual([[]]));
  const changes = 60;
  for (let change = 0; change < changes; change += 1) {
    await sync.write((tx) => tx.insert(workbook).values({ id: `w${String(change).padStart(2, '0')}` }));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [owed, ranBefore] = [queued, runs];
  await vi.waitFor(
    () => {
      expect(results.at(-1)).toHaveLength(changes);
      expect(client.getQueryCache().findAll({ fetchStatus: 'fetching' })).toEqual([]);
    },
    { timeout: 30_000 },
  );
  // Converging takes the runs queued when the changes stopped and those starting after: one in flight and one after the last change.
  expect(owed + runs - ranBefore).toBeLessThanOrEqual(2);
  expect(peak).toBe(1);
  unsubscribe();
  stop();
});

/**
 * A query whose runs the test settles, each run numbered in one sequence with the calls made through the queryFn of its options; an
 * outcome is the number of the run it came from, negative if that run failed.
 */
class Runs implements PromiseLike<number> {
  events = 0;
  readonly running: ((ok: boolean) => void)[] = [];
  readonly calls: { at: number; outcome?: number }[] = [];
  readonly #queryFn: () => Promise<number>;

  constructor(sync: ReturnType<typeof open>) {
    this.#queryFn = queryOptions(sync, this).queryFn;
  }

  toSQL() {
    return { sql: 'select "id" from "workbook"', params: [] };
  }

  // biome-ignore lint/suspicious/noThenProperty: a query is a thenable, each then one run
  then<A = number, B = never>(
    resolve?: ((value: number) => A | PromiseLike<A>) | null,
    reject?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    this.events += 1;
    const started = this.events;
    return new Promise<number>((ok, fail) =>
      this.running.push((succeeds) => (succeeds ? ok(started) : fail(new Error(String(started))))),
    ).then(resolve, reject);
  }

  call() {
    this.events += 1;
    const call: { at: number; outcome?: number } = { at: this.events };
    this.calls.push(call);
    this.#queryFn().then(
      (started) => {
        call.outcome = started;
      },
      (error: Error) => {
        call.outcome = -Number(error.message);
      },
    );
  }

  /** Settles the oldest run still running, if any. */
  settle(ok: boolean) {
    this.running.shift()?.(ok);
  }
}

/** Waits for the timers and promises of the steps before, checking no two runs overlap. */
async function quiet(runs: Runs) {
  for (let tick = 0; tick < 3; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs.running.length).toBeLessThanOrEqual(1);
  }
}

test('calls of one query, however they interleave with its runs settling, each settle as a run starting after them, one run at a time', async () => {
  const steps = fc.array(fc.constantFrom('call', 'ok', 'fail'), { maxLength: 30 });
  await fc.assert(
    fc.asyncProperty(steps, async (steps) => {
      const runs = new Runs(open('app'));
      for (const step of steps) {
        if (step === 'call') runs.call();
        else runs.settle(step === 'ok');
        await quiet(runs);
      }
      while (runs.running.length > 0) {
        runs.settle(true);
        await quiet(runs);
      }
      const started = runs.calls.map(({ at, outcome }) => {
        expect(Math.abs(outcome ?? 0)).toBeGreaterThan(at);
        return Math.abs(outcome ?? 0);
      });
      // A burst of calls owes at most one run once it stops
      const last = runs.calls.at(-1)?.at ?? 0;
      expect(new Set(started.filter((run) => run > last)).size).toBeLessThanOrEqual(1);
    }),
    { numRuns: 100 },
  );
});
