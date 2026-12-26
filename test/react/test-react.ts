import { type QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { createElement, type ReactNode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { offline, type SyncStatus } from '../../src/expo/status.ts';
import { syncline } from '../../src/expo/syncline.ts';
import { SynclineProvider } from '../../src/react/index.ts';
import { queryOptions } from '../../src/react/query-cache.ts';
import { Device } from '../support/test-device.ts';
import { createWorkbook, tables, workbook } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';

// A local database without a native core or a network, for the React tests: queries run on a test device and can be held mid-run.

export const tag = sqliteTable('tag', { id: text().primaryKey() });

/**
 * Creates a local database instance (offline) named name; invokes queried once a query has read its rows, and analyzing before the
 * tables a query reads are found, each waited for.
 */
export function open(
  name = 'app',
  queried: () => void | Promise<void> = () => undefined,
  analyzing: () => void | Promise<void> = () => undefined,
) {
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
    tablesOf: async (sql: string) => {
      await analyzing();
      return device.tablesOf(sql);
    },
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
export function observe(client: QueryClient, sync: ReturnType<typeof open>) {
  const observer = new QueryObserver(client, queryOptions(sync, sync.db.select().from(workbook)));
  const results: { id: string }[][] = [];
  const unsubscribe = observer.subscribe(({ data }) => {
    if (data) results.push(data.map(({ id }) => ({ id })));
  });
  return { results, unsubscribe };
}

/** A hook for open's queried that holds the next query once it has read its rows, until released. */
export function holder() {
  let hold: (() => Promise<void>) | undefined;
  return {
    queried: () => hold?.(),
    /** Holds the next query; resolves once it has read its rows, with the function releasing it, failing it with error if given. */
    next: () =>
      new Promise<(error?: Error) => void>((reached) => {
        hold = () => {
          hold = undefined;
          return new Promise<void>((release, fail) => reached((error) => (error ? fail(error) : release())));
        };
      }),
  };
}

/** Renders children under a query client and a provider of database (none if undefined), collecting errors React could not render past; show renders again with another database or children. */
export function render(client: QueryClient, database: ReturnType<typeof open> | undefined, children: ReactNode) {
  const container = document.createElement('div');
  const errors: unknown[] = [];
  const root = createRoot(container, { onUncaughtError: (error) => errors.push(error) });
  const show = (shown: ReturnType<typeof open> | undefined, content: ReactNode = children) =>
    root.render(createElement(QueryClientProvider, { client }, createElement(SynclineProvider, { value: shown }, content)));
  show(database);
  const click = () => container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return { text: () => container.textContent, errors, show, click, unmount: () => root.unmount() };
}

/** Calls settled once the effects of the render it is part of have run, those of the siblings before it included. */
export function Settled({ settled }: { settled?: (() => void) | undefined }) {
  useEffect(() => settled?.(), [settled]);
  return null;
}
