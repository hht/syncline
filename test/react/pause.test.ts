// @vitest-environment happy-dom
import { QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { expect, test, vi } from 'vitest';
import type { Database } from '../../src/expo/syncline.ts';
import { SynclinePause, useQuery } from '../../src/react/index.ts';
import { workbook } from '../support/test-schema.ts';
import { holder, open, render, Settled } from './test-react.ts';

// Verifies SynclinePause: the queries below a paused one keep their rows and wait, and on resuming run only if a write reached them.

/** Lists the workbooks useQuery reads, recording what each render shows in shown. */
function Workbooks({ shown }: { shown: string[] }) {
  const { data } = useQuery((db) => db.select().from(workbook));
  const text = data ? `rows:${data.map(({ id }) => id).join(',')}` : 'loading';
  shown.push(text);
  return text;
}

/**
 * Renders Workbooks under an outer and an inner pause, paused as outer and inner say, over a database holding the workbook w1 and
 * counting the queries it runs and invoking queried once each has read its rows; show renders again with the pauses given, resolving
 * once their effects have run.
 */
async function mount(outer: boolean, inner: boolean, queried: () => void | Promise<void> = () => undefined) {
  const ran = { runs: 0 };
  const sync = open('app', () => {
    ran.runs += 1;
    return queried();
  });
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w1' }));
  const client = new QueryClient();
  const shown: string[] = [];
  const content = (paused: boolean, nested: boolean, settled?: () => void) => [
    createElement(
      SynclinePause,
      { key: 'pause', paused },
      createElement(SynclinePause, { paused: nested }, createElement(Workbooks, { shown })),
    ),
    createElement(Settled, { key: 'settled', settled }),
  ];
  const rendered = render(client, sync, content(outer, inner));
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1'));
  const show = (paused: boolean, nested = false) => new Promise<void>((settled) => rendered.show(sync, content(paused, nested, settled)));
  /** Writes the workbook id, resolving once its change has reached the cached query. */
  const write = async (id: string) => {
    await sync.write((tx) => tx.insert(workbook).values({ id }));
    await vi.waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.isInvalidated).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { sync, ran, client, shown, rendered, show, write };
}

test('a useQuery under a paused outer pause neither runs nor re-renders on writes to its table, and on resuming runs once', async () => {
  const { ran, client, shown, rendered, show, write } = await mount(false, false);
  await show(true);
  const [runs, renders] = [ran.runs, shown.length];
  await write('w2');
  expect([ran.runs, shown.length, rendered.text()]).toEqual([runs, renders, 'rows:w1']);
  expect(client.getQueryCache().getAll()[0]?.state.data).toEqual([expect.objectContaining({ id: 'w1' })]);
  await show(false);
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1,w2'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ran.runs).toBe(runs + 1);
  expect(shown.slice(1)).not.toContain('loading');
  rendered.unmount();
});

test('resuming a paused useQuery whose tables saw no write runs nothing', async () => {
  const { ran, rendered, show } = await mount(false, false);
  await show(true);
  const runs = ran.runs;
  await show(false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect([ran.runs, rendered.text()]).toEqual([runs, 'rows:w1']);
  rendered.unmount();
});

test('a useQuery first mounted under a paused inner pause reads its rows once, then waits for resuming', async () => {
  const { ran, rendered, show, write } = await mount(false, true);
  const runs = ran.runs;
  await write('w2');
  expect([ran.runs, rendered.text()]).toEqual([runs, 'rows:w1']);
  await show(false);
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1,w2'));
  rendered.unmount();
});

test('a write landing after pausing a useQuery whose run is in flight is read on resuming', async () => {
  const held = holder();
  const { sync, rendered, show } = await mount(false, false, held.queried);
  const reading = held.next();
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w2' }));
  const release = await reading;
  await show(true);
  // Cancels the run in flight, which has read rows without w3.
  await sync.write((tx) => tx.insert(workbook).values({ id: 'w3' }));
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.text()).toBe('rows:w1');
  await show(false);
  await vi.waitFor(() => expect(rendered.text()).toBe('rows:w1,w2,w3'));
  rendered.unmount();
});

test('a useQuery paused for longer than TanStack keeps an unobserved query still has its rows, and resumes without loading', async () => {
  const { client, shown, rendered, show } = await mount(false, false);
  // TanStack drops a query no observer holds once its gcTime, 5 minutes by default, has passed.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await show(true);
    vi.advanceTimersByTime(6 * 60_000);
  } finally {
    vi.useRealTimers();
  }
  expect(client.getQueryCache().getAll()).toHaveLength(1);
  await show(false);
  expect(rendered.text()).toBe('rows:w1');
  expect(shown.slice(1)).not.toContain('loading');
  rendered.unmount();
});

/** How many times build's queries have built their SQL. */
const built = { count: 0 };

/** Reads every workbook, counting each SQL build. */
const build = (db: Database) => {
  const query = db.select().from(workbook);
  const toSQL = query.toSQL.bind(query);
  return Object.assign(query, {
    toSQL: () => {
      built.count += 1;
      return toSQL();
    },
  });
};

/** Counts the workbooks build reads, after label. */
function Counted({ label }: { label: string }) {
  const { data } = useQuery(build);
  return data ? `${label}:${data.length}` : 'loading';
}

test('useQuery builds its SQL only once while it renders with the same build', async () => {
  const sync = open('app');
  const rendered = render(new QueryClient(), sync, createElement(Counted, { label: 'a' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('a:0'));
  const before = built.count;
  rendered.show(sync, createElement(Counted, { label: 'b' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('b:0'));
  expect(built.count).toBe(before);
  rendered.unmount();
});

test('a pause refuses a paused that is not a boolean', async () => {
  for (const paused of [undefined, null, 0, 1, 'false', Number.NaN]) {
    const rendered = render(
      new QueryClient(),
      open('app'),
      createElement(SynclinePause, { paused: paused as unknown as boolean }, 'shown'),
    );
    await vi.waitFor(() => expect(rendered.errors).toEqual([new TypeError('SynclinePause expects paused to be a boolean')]));
    rendered.unmount();
  }
});
