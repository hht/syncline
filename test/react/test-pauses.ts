import { QueryClient } from '@tanstack/react-query';
import { createElement, Fragment, type ReactElement, type ReactNode, StrictMode } from 'react';
import { expect, vi } from 'vitest';
import { useQuery } from '../../src/react/index.ts';
import { workbook } from '../support/test-schema.ts';
import { holder, open, render, Settled, type tag } from './test-react.ts';

// Trees of pauses whose components are the same elements in every render, so only their hooks can render them again, counting the
// queries run and what each component shows in each render.

/** What each component shows, one entry per call. */
type Shown = Record<string, string[]>;

/** The component named name listing table's rows, the workbooks by default: the same element each time. */
export type Listed = (name: string, table?: typeof tag) => ReactElement<{ table: typeof workbook | typeof tag }>;

/** Lists the ids of table's rows, recording what each render shows in shown under name. */
function Rows({ name, table, shown }: { name: string; table: typeof workbook | typeof tag; shown: Shown }) {
  const { data, error } = useQuery((db) => db.select({ id: table.id }).from(table));
  const text = error ? 'failed' : data ? data.map(({ id }) => id).join() : 'loading';
  shown[name] = [...(shown[name] ?? []), text];
  return `${name}:${text} `;
}

/** Waits for the runs and renders a step causes, if any. */
export const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));

/** React as it is, and in StrictMode, which calls a component twice per render and runs its effects twice on mounting. */
export const modes = [
  { mode: 'React', around: Fragment, calls: 1 },
  { mode: 'StrictMode', around: StrictMode, calls: 2 },
];

/**
 * Renders the tree of pauses that state describes over a database holding the workbook w1, counting in ran.runs the queries it runs;
 * show renders it for another state, resolving once its effects have run.
 */
export async function mount<S>({ around, calls }: (typeof modes)[number], first: S, tree: (state: S, rows: Listed) => ReactNode) {
  const held = holder();
  const ran = { runs: 0 };
  const sync = open('app', () => {
    ran.runs += 1;
    return held.queried();
  });
  const add = (id: string, table: typeof workbook | typeof tag = workbook) => sync.write((tx) => tx.insert(table).values({ id }));
  await add('w1');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const shown: Shown = {};
  const elements = new Map<string, ReturnType<Listed>>();
  const rows = (name: string, table: typeof workbook | typeof tag = workbook) => {
    const element = elements.get(name) ?? createElement(Rows, { key: name, name, table, shown });
    elements.set(name, element);
    return element;
  };
  const content = (state: S, settled?: () => void) => createElement(around, null, tree(state, rows), createElement(Settled, { settled }));
  const rendered = render(client, sync, content(first));
  await vi.waitFor(() => expect(rendered.text()).toContain('w1'));
  await quiet();
  const show = async (state: S) => {
    await new Promise<void>((settled) => rendered.show(sync, content(state, settled)));
    await quiet();
  };
  /** Writes the row id, a workbook unless table is another, waiting for what it causes. */
  const write = async (id: string, table?: typeof tag) => {
    await add(id, table);
    await quiet();
  };
  /** Writes the workbook id, resolving once the run it causes has read its rows, with the function letting that run end. */
  const hold = async (id: string) => {
    const reading = held.next();
    await add(id);
    const release = await reading;
    return async () => {
      release();
      await quiet();
    };
  };
  /** What happened since the last call: how many queries ran, and what each component that rendered showed, one entry per render. */
  const since = () => {
    const news = { runs: ran.runs, shown: {} as Shown };
    ran.runs = 0;
    for (const [name, texts] of Object.entries(shown)) {
      news.shown[name] = texts.filter((_, call) => call % calls === 0);
      delete shown[name];
    }
    return news;
  };
  since();
  return { sync, client, held, rendered, show, write, hold, since };
}
