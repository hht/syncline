// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { count, eq, sql } from 'drizzle-orm';
import { createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { SynclineProvider, useQuery, useSyncStatus } from '../../src/react/index.ts';
import { queryOptions } from '../../src/react/query-cache.ts';
import { workbook } from '../support/test-schema.ts';
import { holder, observe, open } from './test-react.ts';

// Verifies TanStack Query integration: query keys and removal of cached queries, and the hooks rendered by React DOM as Expo web renders
// them.

test('generates distinct query keys for databases reopened under the same name across account switches', () => {
  const [first, second] = [open('app'), open('app')];
  const keyOf = (sync: ReturnType<typeof open>) => queryOptions(sync, sync.db.select().from(workbook)).queryKey;
  expect(keyOf(first)).not.toEqual(keyOf(second));
  expect(keyOf(first)).toEqual(keyOf(first));
});

/** Subscribes an observer to the query, as useQuery does, and resolves to its first data, which a cached query has at once. */
const firstResult = (client: QueryClient, sync: ReturnType<typeof open>, query: Parameters<typeof queryOptions>[1]) =>
  new Promise((resolve) => {
    const observer = new QueryObserver(client, queryOptions(sync, query));
    const unsubscribe = observer.subscribe(({ data }) => {
      if (data === undefined) return;
      unsubscribe();
      resolve(data);
    });
    const { data } = observer.getCurrentResult();
    if (data === undefined) return;
    unsubscribe();
    resolve(data);
  });

test('queries with the same SQL but other column names or parameters that JSON cannot tell apart each get their own rows', async () => {
  const sync = open();
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1', note: 'n' }));
  const client = new QueryClient();
  // Both select the note column, so their SQL is the same; only the names their rows hold differ.
  expect(await firstResult(client, sync, sync.db.select({ a: workbook.note }).from(workbook))).toEqual([{ a: 'n' }]);
  expect(await firstResult(client, sync, sync.db.select({ b: workbook.note }).from(workbook))).toEqual([{ b: 'n' }]);
  expect(await firstResult(client, sync, sync.db.select({ c: { a: workbook.note } }).from(workbook))).toEqual([{ c: { a: 'n' } }]);
  expect(await firstResult(client, sync, sync.db.select({ c: { b: workbook.note } }).from(workbook))).toEqual([{ c: { b: 'n' } }]);
  // SQL without an alias, which Drizzle's selection refuses to hand out when read.
  expect(await firstResult(client, sync, sync.db.select({ n: count() }).from(workbook))).toEqual([{ n: 1 }]);
  expect(await firstResult(client, sync, sync.db.select({ m: count() }).from(workbook))).toEqual([{ m: 1 }]);
  expect(await firstResult(client, sync, sync.db.select({ c: { a: sql`1` } }).from(workbook))).toEqual([{ c: { a: 1 } }]);
  expect(await firstResult(client, sync, sync.db.select({ c: { b: sql`1` } }).from(workbook))).toEqual([{ c: { b: 1 } }]);
  // JSON writes both infinities as null.
  const beyond = (bound: number) => sync.db.select({ id: workbook.id }).from(workbook).where(sql`${bound} > 0`);
  expect(await firstResult(client, sync, beyond(Number.POSITIVE_INFINITY))).toEqual([{ id: 'w1' }]);
  expect(await firstResult(client, sync, beyond(Number.NEGATIVE_INFINITY))).toEqual([]);
  // Wrapping only the infinities keeps every other parameter apart, null from the text 'null' among them.
  const isNull = (value: string | null) => sync.db.select({ id: workbook.id }).from(workbook).where(sql`${value} IS NULL`);
  expect(await firstResult(client, sync, isNull(null))).toEqual([{ id: 'w1' }]);
  expect(await firstResult(client, sync, isNull('null'))).toEqual([]);
});

/** Renders children under a query client and a provider of database (none if undefined), collecting errors React could not render past; show renders again with another database or children. */
function render(client: QueryClient, database: ReturnType<typeof open> | undefined, children: ReactNode) {
  const container = document.createElement('div');
  const errors: unknown[] = [];
  const root = createRoot(container, { onUncaughtError: (error) => errors.push(error) });
  const show = (shown: ReturnType<typeof open> | undefined, content: ReactNode = children) =>
    root.render(createElement(QueryClientProvider, { client }, createElement(SynclineProvider, { value: shown }, content)));
  show(database);
  return { text: () => container.textContent, errors, show, unmount: () => root.unmount() };
}

/** Lists the workbooks useQuery reads, or "loading" before its first result. */
function Workbooks() {
  const { data } = useQuery((db) => db.select().from(workbook));
  return data ? `rows:${data.map(({ id }) => id).join(',')}` : 'loading';
}

/** Lists the workbook whose id `id` names, through a query capturing it. */
function One({ id }: { id: string }) {
  const { data } = useQuery((db) => db.select().from(workbook).where(eq(workbook.id, id)));
  return data ? `rows:${data.map((row) => row.id).join(',')}` : 'loading';
}

/** Shows whether the provided database is connected. */
function Status() {
  return useSyncStatus().connected ? 'online' : 'offline';
}

test('useQuery renders local rows and re-renders after a write to its table; unmounting drops its cached queries and stops invalidating', async () => {
  const sync = open('app');
  const client = new QueryClient();
  const rendered = render(client, sync, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:'));
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1'));
  rendered.unmount();
  expect(client.getQueryCache().getAll()).toEqual([]);
  // A query observed on the same client after unmounting keeps its result: nothing invalidates it on writes any more
  const { results, unsubscribe } = observe(client, sync);
  await vi.waitFor(() => expect(results).toEqual([[{ id: 'w1' }]]));
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w2' }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(results).toEqual([[{ id: 'w1' }]]);
  unsubscribe();
});

test('unmounting the provider while a query waits for its run in flight leaves no run waiting: a later mount reads the newest rows', async () => {
  const held = holder();
  const sync = open('app', held.queried);
  const client = new QueryClient();
  const rendered = render(client, sync, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:'));
  const reading = held.next();
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  const release = await reading;
  // The second change's run waits for the first change's, still in flight: TanStack tells the cache's listeners of its fetch, then
  // starts the run in the same call, so the run waits by the time a listener's count is seen
  let fetches = 0;
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'fetch') fetches += 1;
  });
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w2' }));
  await vi.waitFor(() => expect(fetches).toBe(1));
  unsubscribe();
  rendered.unmount();
  expect(client.getQueryCache().getAll()).toEqual([]);
  release();
  const again = render(client, sync, createElement(Workbooks));
  await vi.waitFor(() => expect(again.text()).toBe('rows:w1,w2'));
  expect([...rendered.errors, ...again.errors]).toEqual([]);
  again.unmount();
});

test('useQuery runs again when a value its query captures changes, without any write', async () => {
  const sync = open('app');
  await sync.write((tx) => tx.insert(workbook).values([{ id: 'w1' }, { id: 'w2' }]));
  const rendered = render(new QueryClient(), sync, createElement(One, { id: 'w1' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1'));
  rendered.show(sync, createElement(One, { id: 'w2' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w2'));
  rendered.unmount();
});

test('switching the provided database drops the cached queries of the previous one and reads the new one', async () => {
  const [first, second] = [open('app'), open('app')];
  await second.write((tx) => tx.insert(workbook).values({ id: 'w9' }));
  const client = new QueryClient();
  const rendered = render(client, first, createElement(Workbooks));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:'));
  client.setQueryData(['app'], 'kept');
  rendered.show(second);
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w9'));
  expect(client.getQueryData(['app'])).toBe('kept');
  client.removeQueries({ queryKey: ['app'] });
  expect(
    client
      .getQueryCache()
      .getAll()
      .map(({ queryKey }) => queryKey),
  ).toEqual([queryOptions(second, second.db.select().from(workbook)).queryKey]);
  rendered.unmount();
});

test('without a database the subtree still renders, and a hook reading it throws', async () => {
  const plain = render(new QueryClient(), undefined, 'signed out');
  await vi.waitFor(() => expect(plain.text()).toBe('signed out'));
  const reading = render(new QueryClient(), undefined, createElement(Workbooks));
  await vi.waitFor(() =>
    expect(reading.errors).toEqual([new Error('No open Syncline instance: wrap in a SynclineProvider that provides a database')]),
  );
  plain.unmount();
  reading.unmount();
});

test('useSyncStatus renders the current status and re-renders when it changes', async () => {
  const sync = open('app');
  const rendered = render(new QueryClient(), sync, createElement(Status));
  await vi.waitFor(() => expect(rendered.text()).toBe('offline'));
  sync.report({ connected: true });
  await vi.waitFor(() => expect(rendered.text()).toBe('online'));
  // Switching the provided database follows the status of the new one.
  const next = open('app');
  rendered.show(next);
  await vi.waitFor(() => expect(rendered.text()).toBe('offline'));
  next.report({ connected: true });
  await vi.waitFor(() => expect(rendered.text()).toBe('online'));
  rendered.unmount();
});
