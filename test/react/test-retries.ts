import { type DefaultOptions, QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { vi } from 'vitest';
import { useQuery } from '../../src/react/index.ts';
import { workbook } from '../support/test-schema.ts';
import { open, render } from './test-react.ts';

// A failing useQuery on a clock the tests move.

export function Status() {
  return useQuery((db) => db.select().from(workbook)).status;
}

type Options = { queries?: NonNullable<DefaultOptions['queries']>; healthy?: (at: number) => boolean; takes?: number };

/** Shows the status of a query whose runs take `takes` ms and fail unless `healthy` at the time, in ms since it was first shown. */
export async function failing({ queries = {}, healthy = () => false, takes = 0 }: Options = {}) {
  const from = performance.now();
  const at = () => performance.now() - from;
  const runs: number[] = [];
  const sync = open('app', async () => {
    runs.push(at());
    if (takes > 0) await new Promise((resolve) => setTimeout(resolve, takes));
    if (!healthy(at())) throw new Error('engine failed');
  });
  const client = new QueryClient({ defaultOptions: { queries } });
  const rendered = render(client, sync, createElement(Status));
  const shown: [number, string | null][] = [];
  /** Moves the clock to `time` in steps of 10 ms, recording each status shown and calling `tick` at each step. */
  const until = async (time: number, tick?: (at: number) => unknown) => {
    while (at() < time) {
      await vi.advanceTimersByTimeAsync(10);
      if (rendered.text() !== shown.at(-1)?.[1]) shown.push([at(), rendered.text()]);
      await tick?.(at());
    }
  };
  let written = 0;
  const write = () => {
    written += 1;
    return sync.write((tx) => tx.insert(workbook).values({ id: `w${written}` }));
  };
  /** Writes every `period` ms. */
  const every = (period: number) => (time: number) => (time % period === 0 ? write() : undefined);
  let errorAt: number | undefined;
  // Read from the cache: a write soon after hides the error before the next look at the screen
  client.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'error') errorAt ??= at();
  });
  const firstError = () => errorAt;
  return { sync, client, rendered, runs, shown, until, write, every, firstError };
}
