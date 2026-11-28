// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { count, eq, sql } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { offline, type SyncStatus } from '../../src/expo/status.ts';
import { syncline } from '../../src/expo/syncline.ts';
import { SynclineProvider, useQuery, useSyncStatus } from '../../src/react/index.ts';
import { invalidateOnChange, queryOptions } from '../../src/react/query-cache.ts';
import { Device } from '../support/test-device.ts';
import { createWorkbook, tables, workbook } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Verifies TanStack Query integration: query key construction, table-based cache invalidation, and refetch behavior, and the hooks
// rendered by React DOM as Expo web renders them.

const tag = sqliteTable('tag', { id: text().primaryKey() });

/** Creates a local database instance (offline) named name; invokes queried once a query has read its rows, which wait for it. */
function open(name = 'app', queried: () => void | Promise<void> = () => undefined) {
  const device = new Device(deviceStorage(createWorkbook, 'CREATE TABLE tag (id TEXT PRIMARY KEY)'), [...tables, tag]);
  let status: SyncStatus = {
    ...offline,
    pending: 0,
    hasSynced: false,
    downloadError: undefined,
    uploadError: undefined,
    updateNeeded: false,
  };
  const listeners = new Set<(status: SyncStatus) => void>();
  const channel = {
    waitForReady: async () => undefined,
    status: () => status,
    onStatus: (listener: (status: SyncStatus) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    sync: async () => undefined,
    resync: async () => undefined,
    reconnect: () => undefined,
  };
  const platform = { shared: () => channel, close: async () => undefined, delete: async () => undefined };
  const local = {
    query: async (sql: string, params: unknown[]) => {
      const rows = device.query(sql, params);
      await queried();
      return rows;
    },
    tablesOf: async (sql: string) => device.tablesOf(sql),
    write: <T>(body: (execute: (sql: string, params: unknown[]) => Promise<unknown[][]>) => Promise<T>) =>
      device.write((execute) => body(async (sql, params) => execute(sql, params))),
    onChange: (listener: (tables: ReadonlySet<string>) => void) => device.onChange(listener),
    onHeld: () => () => undefined,
  };
  /** Changes the private space status as the core reports it, notifying subscribers. */
  const report = (change: Partial<SyncStatus>) => {
    status = { ...status, ...change };
    for (const listener of listeners) listener(status);
  };
  return Object.assign(
    syncline(name, local, channel, platform, async () => 'token'),
    { report },
  );
}

/** Mounts a query observer matching a useQuery subscriber, recording results over time. */
function observe(client: QueryClient, sync: ReturnType<typeof open>) {
  const observer = new QueryObserver(client, queryOptions(sync, sync.db.select().from(workbook)));
  const results: { id: string }[][] = [];
  const unsubscribe = observer.subscribe(({ data }) => {
    if (data) results.push(data.map(({ id }) => ({ id })));
  });
  return { results, unsubscribe };
}

/** A hook for open's queried that holds the next query once it has read its rows, until released. */
function holder() {
  let hold: (() => Promise<void>) | undefined;
  return {
    queried: () => hold?.(),
    /** Holds the next query; resolves once it has read its rows, with the function releasing it. */
    next: () =>
      new Promise<() => void>((reached) => {
        hold = () => {
          hold = undefined;
          return new Promise<void>((release) => reached(release));
        };
      }),
  };
}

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

test('useQuery runs again when a value its query captures changes, without any write', async () => {
  const sync = open('app');
  await sync.write((tx) => tx.insert(workbook).values([{ id: 'w1' }, { id: 'w2' }]));
  function One({ id }: { id: string }) {
    const { data } = useQuery((db) => db.select().from(workbook).where(eq(workbook.id, id)));
    return data ? `rows:${data.map((row) => row.id).join(',')}` : 'loading';
  }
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
  function Status() {
    return useSyncStatus().connected ? 'online' : 'offline';
  }
  const rendered = render(new QueryClient(), sync, createElement(Status));
  await vi.waitFor(() => expect(rendered.text()).toBe('offline'));
  sync.report({ connected: true });
  await vi.waitFor(() => expect(rendered.text()).toBe('online'));
  rendered.unmount();
});
