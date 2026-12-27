import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { maxAlarm } from '../../../src/cloud/limits.ts';
import { type ExportOptions, Exports } from '../../../src/features/exports.ts';
import { eachHostile, isRecord, refusal } from '../../support/test-hostile.ts';

// Export options as an integrator hands them over: each value is taken as given or refused on construction, naming the option.

const context = {
  poll: () => ({ ops: [], next: 'next', done: true }),
  by: () => undefined,
  reserved: 'syncline:',
  events: () => undefined,
};
const exporter = { position: async () => undefined, write: async () => undefined };
const construct = (options: ExportOptions) => refusal(() => new Exports(context, options));
const exportersRefused = JSON.stringify('TypeError: exporters must be a record of exporters, each with position and write functions');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

test('exporters is taken when a record of objects each with position and write functions, or construction throws naming it', async () => {
  const halves = [{ write: exporter.write }, { position: exporter.position }, { position: 1, write: exporter.write }, exporter];
  await eachHostile(halves, async (value) => {
    const legal = value === exporter;
    expect(await construct({ exporters: { stats: value } as never })).toBe(legal ? undefined : exportersRefused);
  });
  await eachHostile([{ stats: exporter }, Object.assign(Object.create(null), { stats: exporter })], async (value) => {
    const legal = value === undefined || (isRecord(value) && Object.values(value).every((each) => each === exporter));
    expect(await construct({ exporters: value as never })).toBe(legal ? undefined : exportersRefused);
  });
});

test('exportDelay is taken when milliseconds of at least 0 whose time from now fits an alarm, or construction throws naming it', async () => {
  const last = maxAlarm - Date.now();
  await eachHostile([last, last + 1], async (value) => {
    const legal = value === undefined || (typeof value === 'number' && value >= 0 && value <= last);
    expect(await construct({ exporters: { stats: exporter }, exportDelay: value as number })).toBe(
      legal
        ? undefined
        : JSON.stringify(
            `Error: exportDelay must be milliseconds of at least 0 that from now fit an alarm (before 2262): ${String(value)}`,
          ),
    );
  });
});

test('exportBudget is taken when more than 0 and at most 780,000 milliseconds, or construction throws naming it', async () => {
  await eachHostile([780_000, 780_001], async (value) => {
    const legal = value === undefined || (typeof value === 'number' && value > 0 && value <= 780_000);
    expect(await construct({ exporters: { stats: exporter }, exportBudget: value as number })).toBe(
      legal ? undefined : JSON.stringify(`Error: exportBudget must be more than 0 and at most 780000 milliseconds: ${String(value)}`),
    );
  });
});

test('a failed export backs off from its delay, and from at least a second', () => {
  const retry = (exportDelay: number) =>
    new Exports(context, { exporters: { stats: exporter }, exportDelay }).chore('syncline:export:stats', 0)?.retry;
  expect([retry(0), retry(60_000)]).toEqual([
    { base: 1000, max: 3_600_000 },
    { base: 60_000, max: 3_600_000 },
  ]);
});

test('the scheduled task of an exporter removed since is none of the exporters left, also when it was named as something every object inherits', () => {
  const left = new Exports(context, { exporters: { stats: exporter } });
  expect(['stats', 'toString', 'constructor', 'gone'].map((name) => left.chore(`syncline:export:${name}`, 0) !== undefined)).toEqual([
    true,
    false,
    false,
    false,
  ]);
});
