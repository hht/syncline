// @vitest-environment happy-dom
import { type DefaultOptions, dehydrate, hashKey, hydrate, QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { expect, test, vi } from 'vitest';
import { useQuery } from '../../src/react/index.ts';
import { workbook } from '../support/test-schema.ts';
import { open, render } from './test-react.ts';

// Verifies that useQuery keeps its rows current whatever defaults and cached queries the app's QueryClient carries.

/** Lists the workbooks useQuery reads, or its status while it has none. */
function Workbooks() {
  const { data, status } = useQuery((db) => db.select().from(workbook));
  return data ? `rows:${data.map(({ id }) => id).join()}` : status;
}

/** Shows the query's status, and runs it again when clicked. */
function Status() {
  const { status, refetch } = useQuery((db) => db.select().from(workbook));
  return createElement('button', { onClick: () => void refetch(), type: 'button' }, status);
}

/** Renders Workbooks over sync under a client defaulting its queries to queries, resolving once it shows first. */
async function mount(sync: ReturnType<typeof open>, queries: NonNullable<DefaultOptions['queries']>, first = 'rows:') {
  const rendered = render(new QueryClient({ defaultOptions: { queries } }), sync, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe(first));
  return rendered;
}

/** Waits for the runs a step causes, if any. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));

test('a useQuery mounted again reads what changed while it was unmounted, though the client defaults to no refetch on mounting', async () => {
  const sync = open('app');
  const rendered = await mount(sync, { refetchOnMount: false });
  rendered.show(sync, 'gone');
  await vi.waitFor(() => expect(rendered.text()).toBe('gone'));
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  await quiet();
  rendered.show(sync, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1'));
  rendered.unmount();
});

test('a useQuery that failed runs again when mounted again, though the client defaults to no retry on mounting', async () => {
  let failing = true;
  const sync = open('app', () => {
    if (failing) throw new Error('engine failed');
  });
  const rendered = await mount(sync, { retry: false, retryOnMount: false }, 'error');
  rendered.show(sync, 'gone');
  await vi.waitFor(() => expect(rendered.text()).toBe('gone'));
  failing = false;
  rendered.show(sync, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:'));
  rendered.unmount();
});

test('a useQuery runs only when its table changes, though the client defaults to refetching at an interval, on mounting, on focus, and on reconnecting', async () => {
  let runs = 0;
  const sync = open('app', () => {
    runs += 1;
  });
  const always = 'always' as const;
  const queries = {
    refetchInterval: 5,
    refetchIntervalInBackground: true,
    refetchOnMount: always,
    refetchOnWindowFocus: always,
    refetchOnReconnect: always,
  };
  const rendered = await mount(sync, queries);
  rendered.show(sync, 'gone');
  await quiet();
  rendered.show(sync, createElement(Workbooks));
  await quiet();
  for (const event of ['visibilitychange', 'offline', 'online']) {
    window.dispatchEvent(new Event(event));
    await quiet();
  }
  expect(runs).toBe(1);
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1'));
  await quiet();
  expect(runs).toBe(2);
  rendered.unmount();
});

test('a useQuery reads the database, not what a persister the client defaults to stored', async () => {
  const rendered = await mount(open('app'), { persister: () => Promise.resolve([{ id: 'stored' }]) });
  rendered.unmount();
});

test('rows an app saved with its query cache are never shown for a database opened after a restart', async () => {
  /** The options of the query for the workbooks of a database just opened, as the first in an app just started. */
  const started = async (name: string) => {
    vi.resetModules();
    const { queryOptions } = await import('../../src/react/query-cache.ts');
    const sync = open(name);
    await sync.write((tx) => tx.insert(workbook).values({ id: name }));
    return queryOptions(sync, sync.db.select({ id: workbook.id }).from(workbook));
  };
  const client = new QueryClient();
  expect(await client.fetchQuery(await started('first'))).toEqual([{ id: 'first' }]);
  const restored = new QueryClient();
  hydrate(restored, JSON.parse(JSON.stringify(dehydrate(client))) as ReturnType<typeof dehydrate>);
  expect(restored.getQueryCache().getAll()).toHaveLength(1);
  expect(await restored.fetchQuery(await started('second'))).toEqual([{ id: 'second' }]);
});

test.for([
  { retry: undefined, runs: 4 },
  { retry: 1, runs: 2 },
  { retry: false, runs: 1 },
  { retry: (failures: number) => failures < 2, runs: 3 },
] as const)(
  'a useQuery that keeps failing while writes keep coming shows its error after as many runs as retry $retry gives it',
  async ({ retry, runs }) => {
    let ran = 0;
    const sync = open('app', () => {
      ran += 1;
      throw new Error('engine failed');
    });
    const queryKeyHashFn = (key: readonly unknown[]) => `app ${hashKey(key)}`;
    const queries = { ...(retry !== undefined && { retry }), retryDelay: 60_000, queryKeyHashFn };
    const client = new QueryClient({ defaultOptions: { queries } });
    const { text, unmount } = render(client, sync, createElement(Workbooks));
    await vi.waitFor(() => expect(ran).toBe(1));
    // Each write runs the query again before TanStack retries it
    for (let written = 1; written < runs; written += 1) {
      await quiet();
      expect(text()).toBe('pending');
      await sync.write((tx) => tx.insert(workbook).values({ id: `w${written}` }));
      await vi.waitFor(() => expect(ran).toBe(written + 1));
    }
    await vi.waitFor(() => expect(text()).toBe('error'));
    // Reset, as an app trying again does, it has every retry again
    void client.resetQueries();
    await vi.waitFor(() => expect(ran).toBe(runs + 1));
    await quiet();
    expect(text()).toBe(runs === 1 ? 'error' : 'pending');
    unmount();
  },
);

test('a useQuery has every retry again once it ran, or once it showed its error and is run again', async () => {
  let failures = 0;
  let ran = 0;
  const sync = open('app', () => {
    ran += 1;
    if (failures === 0) return;
    failures -= 1;
    throw new Error('engine failed');
  });
  const client = new QueryClient();
  client.setQueryDefaults([], { retry: 1, retryDelay: 100 });
  const rendered = render(client, sync, createElement(Status));
  await vi.waitFor(() => expect(rendered.text()).toBe('success'));
  /** Writes, cutting the retry the run before waits for, if it failed; resolves once the run it causes ended. */
  const write = async (id: string) => {
    const before = ran;
    await sync.write((tx) => tx.insert(workbook).values({ id }));
    await vi.waitFor(() => expect(ran).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  failures = 1;
  await write('w1');
  await write('w2');
  // Counting the failure before w2 ran, this one would show
  failures = 1;
  await write('w3');
  expect(rendered.text()).toBe('success');
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  for (const again of [() => rendered.click(), () => write('later')]) {
    failures = 2;
    await write(`${again} 1`);
    await write(`${again} 2`);
    await vi.waitFor(() => expect(rendered.text()).toBe('error'));
    failures = 1;
    const before = ran;
    await again();
    await vi.waitFor(() => expect(ran).toBe(before + 2));
    await vi.waitFor(() => expect(rendered.text()).toBe('success'));
  }
  rendered.unmount();
});
