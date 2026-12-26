// @vitest-environment happy-dom
import { cloneElement, createElement, type ReactNode } from 'react';
import { expect, test, vi } from 'vitest';
import { SynclinePause, SynclineProvider } from '../../src/react/index.ts';
import { workbook } from '../support/test-schema.ts';
import { type Listed, modes, mount, quiet } from './test-pauses.ts';
import { open, tag } from './test-react.ts';

// Verifies that a SynclinePause pausing or resuming renders no useQuery below it by itself: only rows that changed do, read by one run
// per query a write reached.

const nothing = { runs: 0, shown: {} };
/** One useQuery below a pause and another sharing its query beside it. */
const shared = (paused: boolean, rows: Listed) => [createElement(SynclinePause, { key: 'pause', paused }, rows('a')), rows('b')];
const one = (paused: boolean, rows: Listed) => createElement(SynclinePause, { paused }, rows('a'));

test.each(modes)('pausing and resuming without a write runs nothing and renders nothing ($mode)', async (mode) => {
  const { show, since, rendered } = await mount<boolean>(mode, false, one);
  for (const paused of [true, false, true, false]) {
    await show(paused);
    expect(since()).toEqual(nothing);
  }
  rendered.unmount();
});

test.each(modes)(
  'a write while paused renders nothing until resuming, which runs once and renders only the new rows ($mode)',
  async (mode) => {
    const { show, write, since, rendered } = await mount<boolean>(mode, false, one);
    await show(true);
    await write('w2');
    await write('w3');
    expect(since()).toEqual(nothing);
    await show(false);
    expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3'] } });
    // Resumed for good: the next write shows at once.
    await write('w4');
    expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3,w4'] } });
    rendered.unmount();
  },
);

test.each(modes)('a write to another table while paused neither runs nor renders anything on resuming ($mode)', async (mode) => {
  const { show, write, since, rendered } = await mount<boolean>(mode, false, one);
  await show(true);
  await write('t1', tag);
  await show(false);
  expect(since()).toEqual(nothing);
  rendered.unmount();
});

test.each(modes)('under two pauses a query runs once both have resumed, one after the other or in one commit ($mode)', async (mode) => {
  const { show, write, since, rendered } = await mount(mode, [false, false], ([outer, inner], rows) =>
    createElement(SynclinePause, { paused: outer === true }, createElement(SynclinePause, { paused: inner === true }, rows('a'))),
  );
  /** Pauses both and writes the workbook id, then resumes the pauses commit by commit, only the last leaving both resumed. */
  const resume = async (id: string, ...commits: [boolean, boolean][]) => {
    await show([true, true]);
    await write(id);
    for (const paused of commits) {
      expect(since()).toEqual(nothing);
      await show(paused);
    }
  };
  await resume('w2', [true, false], [false, false]);
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2'] } });
  await resume('w3', [false, true], [false, false]);
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3'] } });
  await resume('w4', [false, false]);
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3,w4'] } });
  // The outer one pauses in the commit that resumes the inner one, whose effects run first.
  await resume('w5', [false, true], [true, false], [false, false]);
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3,w4,w5'] } });
  rendered.unmount();
});

test.each(modes)('when one pause resumes and another pauses in one commit, only the resumed one runs its query ($mode)', async (mode) => {
  // Pausing after and before the resumed pause, whose effects run first.
  for (const order of [
    ['a', 'b'],
    ['b', 'a'],
  ]) {
    const { show, write, since, rendered } = await mount<string | undefined>(mode, undefined, (paused, rows) =>
      order.map((name) => createElement(SynclinePause, { key: name, paused: paused === name }, name === 'a' ? rows('a') : rows('b', tag))),
    );
    await show('a');
    await write('w2');
    expect(since()).toEqual(nothing);
    await show('b');
    expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2'] } });
    await write('t1', tag);
    expect(since()).toEqual(nothing);
    rendered.unmount();
  }
});

test.each(modes)(
  'a paused useQuery sharing its query with an unpaused one follows it, and resuming runs nothing more ($mode)',
  async (mode) => {
    const { show, write, since, rendered } = await mount<boolean>(mode, false, shared);
    await show(true);
    await write('w2');
    expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2'], b: ['w1,w2'] } });
    await show(false);
    expect(since()).toEqual(nothing);
    rendered.unmount();
  },
);

test.each(modes)('resuming while an unpaused useQuery runs the shared query joins that run ($mode)', async (mode) => {
  const { hold, show, since, rendered } = await mount<boolean>(mode, false, shared);
  await show(true);
  const release = await hold('w2');
  await show(false);
  await release();
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2'], b: ['w1,w2'] } });
  rendered.unmount();
});

test.each(modes)('a useQuery mounted in the commit that resumes its pause reads its rows and follows writes ($mode)', async (mode) => {
  const { show, write, since, rendered } = await mount<boolean>(mode, true, (paused, rows) =>
    createElement(SynclinePause, { paused }, rows('a'), paused ? null : rows('b'), paused ? null : rows('c', tag)),
  );
  await write('w2');
  expect(since()).toEqual(nothing);
  await show(false);
  // b shares the query a has cached, so it may show its older rows until the run lands; c has no rows yet.
  expect(since().runs).toBe(2);
  expect(rendered.text()).toBe('a:w1,w2 b:w1,w2 c: ');
  await write('w3');
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3'], b: ['w1,w2,w3'] } });
  rendered.unmount();
});

test.each(modes)(
  'a useQuery mounted with its pause already paused shows its cached rows in one render, running nothing ($mode)',
  async (mode) => {
    const { show, write, since, rendered } = await mount<boolean>(mode, false, (mounted, rows) => [
      createElement(SynclinePause, { key: 'a', paused: mounted }, rows('a')),
      mounted ? createElement(SynclinePause, { key: 'b', paused: true }, rows('b')) : null,
    ]);
    await write('w2');
    since();
    await show(true);
    expect(since()).toEqual({ runs: 0, shown: { b: ['w1,w2'] } });
    rendered.unmount();
  },
);

test.each(modes)('a write landing after pausing a useQuery whose run is in flight is read on resuming ($mode)', async (mode) => {
  const { hold, show, write, since, rendered } = await mount<boolean>(mode, false, one);
  const release = await hold('w2');
  await show(true);
  await write('w3');
  await release();
  expect(since()).toEqual({ runs: 1, shown: {} });
  await show(false);
  expect(since()).toEqual({ runs: 1, shown: { a: ['w1,w2,w3'] } });
  rendered.unmount();
});

test.each(modes)(
  'a useQuery that changes its query while paused runs the new one on resuming if it is out of date ($mode)',
  async (mode) => {
    const { show, write, since, rendered } = await mount(mode, { paused: false, tags: false }, ({ paused, tags }, rows) =>
      createElement(SynclinePause, { paused }, tags ? cloneElement(rows('a'), { table: tag }) : rows('a')),
    );
    await show({ paused: false, tags: true });
    await show({ paused: false, tags: false });
    // No one observes the tags, whose cached rows this leaves out of date.
    await write('t1', tag);
    await show({ paused: true, tags: false });
    since();
    await show({ paused: true, tags: true });
    expect([since().runs, rendered.text()]).toEqual([0, 'a: ']);
    await show({ paused: false, tags: true });
    expect(since().runs).toBe(1);
    expect(rendered.text()).toBe('a:t1 ');
    rendered.unmount();
  },
);

test.each(modes)('a query that failed without rows does not run again on resuming ($mode)', async (mode) => {
  const { sync, client, held, show, since, rendered } = await mount<boolean>(mode, false, (paused, rows) =>
    createElement(SynclinePause, { paused }, rows('a'), rows('c', tag)),
  );
  const reading = held.next();
  void client.resetQueries({ predicate: ({ queryKey }) => String(queryKey[2]).includes('tag') });
  (await reading)(new Error('engine failed'));
  await quiet();
  expect(rendered.text()).toBe('a:w1 c:failed ');
  since();
  await show(true);
  await show(false);
  expect(since()).toEqual(nothing);
  await sync.write((tx) => tx.insert(tag).values({ id: 't1' }));
  await vi.waitFor(() => expect(rendered.text()).toBe('a:w1 c:t1 '));
  rendered.unmount();
});

test.each(modes)('a pause around the provider resumes the queries below it ($mode)', async (mode) => {
  const other = open('other');
  const inside = (paused: boolean, rows: (name: string) => ReactNode) => [
    rows('a'),
    createElement(SynclinePause, { key: 'pause', paused }, createElement(SynclineProvider, { value: other }, rows('b'))),
  ];
  const { show, rendered } = await mount<boolean>(mode, false, inside);
  await show(true);
  await other.write((tx) => tx.insert(workbook).values({ id: 'o1' }));
  await quiet();
  expect(rendered.text()).toBe('a:w1 b: ');
  await show(false);
  expect(rendered.text()).toBe('a:w1 b:o1 ');
  rendered.unmount();
});

test.each(modes)(
  'once unmounted, a component below two pauses no longer runs its query on resuming, nor does unmounting the pauses ($mode)',
  async (mode) => {
    const { client, show, write, since, rendered } = await mount(mode, { paused: false, mounted: true }, ({ paused, mounted }, rows) =>
      createElement(SynclinePause, { paused }, createElement(SynclinePause, { paused }, mounted ? rows('a') : null)),
    );
    await show({ paused: true, mounted: true });
    await write('w2');
    await show({ paused: true, mounted: false });
    await show({ paused: false, mounted: false });
    expect(since()).toEqual(nothing);
    expect(client.getQueryCache().getAll()[0]?.state.isInvalidated).toBe(true);
    await show({ paused: true, mounted: false });
    await show({ paused: true, mounted: true });
    expect(since()).toEqual({ runs: 0, shown: { a: ['w1'] } });
    rendered.unmount();
    await quiet();
    expect(since()).toEqual(nothing);
  },
);
