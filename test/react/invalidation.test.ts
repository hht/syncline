// @vitest-environment happy-dom
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { invalidateOnChange, queryOptions } from '../../src/react/query-cache.ts';
import { workbook } from '../support/test-schema.ts';
import { holder, observe, open, tag } from './test-react.ts';

// Writes reach the cached queries reading the tables they changed, whatever those queries are doing when the change arrives.

test('a change arriving while the first run of a query reading its table is in flight runs it again, delivering the new rows', async () => {
  const held = holder();
  const sync = open('app', held.queried);
  // Warms table dependency analysis so first query execution does not wait on query plan.
  await new QueryClient().fetchQuery(queryOptions(sync, sync.db.select().from(workbook)));
  const client = new QueryClient();
  const stop = invalidateOnChange(client, sync);
  const reading = held.next();
  const { results, unsubscribe } = observe(client, sync);
  // The first run has read no rows and waits; the write's change arrives before its rows reach TanStack.
  const release = await reading;
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  release();
  await vi.waitFor(() => expect(results.at(-1)).toEqual([{ id: 'w1' }]));
  unsubscribe();
  stop();
});

test('a write runs again exactly the cached queries reading a table it changed, and lets the first run of the others finish', async () => {
  const held = holder();
  let runs = { workbook: 0, tag: 0, both: 0 };
  const sync = open('app', held.queried);
  const client = new QueryClient();
  client.setQueryData(['app'], 'kept');
  const stop = invalidateOnChange(client, sync);
  const queries = {
    workbook: sync.db.select({ id: workbook.id }).from(workbook),
    tag: sync.db.select({ id: tag.id }).from(tag),
    both: sync.db.select({ id: workbook.id }).from(workbook).innerJoin(tag, eq(tag.id, workbook.id)),
  };
  const observers = Object.entries(queries).map(([name, query]) => {
    const observer = new QueryObserver(client, {
      ...queryOptions(sync, query),
      queryFn: async () => {
        runs = { ...runs, [name]: runs[name as keyof typeof runs] + 1 };
        return await queryOptions(sync, query).queryFn();
      },
    });
    return observer.subscribe(() => undefined);
  });
  /** Waits for the runs to reach counts, then for every query to finish, and checks no further run started. */
  const ranTo = async (counts: typeof runs) => {
    await vi.waitFor(() => expect(runs).toEqual(counts));
    await vi.waitFor(() => expect(client.getQueryCache().findAll({ fetchStatus: 'fetching' })).toEqual([]));
    expect(runs).toEqual(counts);
  };
  await ranTo({ workbook: 1, tag: 1, both: 1 });
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  await ranTo({ workbook: 2, tag: 1, both: 2 });
  await sync.write((tx) => tx.insert(tag).values({ id: 'w1' }));
  await ranTo({ workbook: 2, tag: 2, both: 3 });
  // The first run of a query reading tag is in flight when a write to workbook arrives: it still delivers its rows.
  const reading = held.next();
  const fresh = new QueryObserver(client, queryOptions(sync, sync.db.select({ tag: tag.id }).from(tag)));
  const results: unknown[] = [];
  const unsubscribe = fresh.subscribe(({ data }) => data && results.push(data));
  const release = await reading;
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w2' }));
  release();
  await vi.waitFor(() => expect(results).toEqual([[{ tag: 'w1' }]]));
  expect(client.getQueryData(['app'])).toBe('kept');
  for (const stopObserving of [...observers, unsubscribe]) stopObserving();
  stop();
});
