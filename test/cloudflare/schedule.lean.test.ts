import { expect, onTestFinished, test, vi } from 'vitest';
import { lease } from '../../src/cloud/limits.ts';
import { Schedule } from '../../src/cloudflare/schedule.ts';
import { lean } from '../support/test-lean.ts';
import { random } from '../support/test-random.ts';
import { flush, scheduleStorage } from '../worker/test-schedule-table.ts';

// Holds when an object's tasks run to its Lean definition (proofs/Spec/Schedule.lean), whose theorems say that no task is lost, that the
// alarm is set while there is one, and how long failures and resets hold a task back. Random requests, runs, failures, and resets drive the
// real schedule on SQLite, and its table, the tasks under way, and the alarm are compared after each.

/** An event as Schedule.EventInput takes it. */
type Event = { op: string; name: number; due: number; release: boolean; now: number; more: boolean; wait?: [number, number] };
const none = { name: 0, due: 0, release: false, now: 0, more: false };
type Seen = { table: number[][]; runs: number[]; alarm: number | null };

const day = 86_400_000;
/** The first two tasks are Syncline's own, which can fail and have more to do; an integrator's cannot. */
const names = ['syncline:a', 'syncline:b', 'x', 'y'];
const own = 2;

let clock = 0;

class Script {
  readonly events: Event[] = [];
  readonly seen: Seen[] = [];
  readonly #random: () => number;
  /** What most runs of this script do. */
  readonly #habit: 'end' | 'fail' | 'reset';
  readonly #storage = scheduleStorage();
  #schedule = this.#started();
  /** Ends a task under way: `more` if it has more to do, or failing. */
  #runs = new Map<number, { end: (more: boolean) => void; fail: (error: Error) => void }>();

  constructor(seed: number) {
    this.#random = random(seed);
    this.#habit = this.#pick(['end', 'fail', 'reset']);
    clock = 1_000_000;
    vi.setSystemTime(clock);
  }

  #pick<T>(items: readonly T[]) {
    return items[Math.floor(this.#random() * items.length)] as T;
  }

  #started() {
    return new Schedule(this.#storage.storage);
  }

  #run(name: string) {
    return new Promise<boolean>((end, fail) => {
      this.#runs.set(names.indexOf(name), { end, fail });
    });
  }

  /** Bounds of a task's waits, kept with its run. */
  readonly #retry = { base: 1000, max: 5000 };

  /** Runs the alarm set for `time`, which may have come some time ago. */
  async #begin(time: number) {
    this.#storage.held.alarm = null;
    const chore = (name: string) => ({ run: () => this.#run(name), retry: this.#retry, failed: () => undefined });
    void this.#schedule.run(chore, async (name) => void (await this.#run(name)), time);
    await flush();
  }

  async #finish(name: number): Promise<Event> {
    const run = this.#runs.get(name);
    this.#runs.delete(name);
    const often = this.#habit === 'fail' ? ['fail', 'fail', 'fail', 'fail'] : [];
    const outcome = this.#pick(['done', 'fail', ...(name < own ? ['more'] : []), ...often]);
    if (outcome === 'fail') run?.fail(new Error('failed'));
    else run?.end(outcome === 'more');
    await flush();
    const wait: [number, number] = [this.#retry.base, this.#retry.max];
    return { ...none, op: 'finish', name, now: clock, more: outcome === 'more', ...(outcome === 'fail' && name < own && { wait }) };
  }

  async #request(): Promise<Event> {
    const name = this.#pick([0, 1, 2, 3]);
    const due = clock + this.#pick([-5, 0, 1, 700, lease, 2 * day]);
    const op = this.#pick(['by', 'by', 'by', 'ensure', 'at', 'cancel']);
    const task = names[name] as string;
    if (op === 'by') this.#schedule.by(task, due);
    else if (op === 'ensure') this.#schedule.ensure(task, due);
    else if (op === 'at') this.#schedule.at(task, due);
    else this.#schedule.cancel(task);
    await this.#schedule.arm();
    return { ...none, op: op === 'ensure' ? 'by' : op, name, due, release: op === 'by' };
  }

  /** The object resets, dropping the runs under way, and starts again. */
  async #reset(): Promise<Event> {
    this.#runs = new Map();
    this.#schedule = this.#started();
    await this.#schedule.arm();
    return { ...none, op: 'reset' };
  }

  async step() {
    const action = this.#random();
    if (this.#random() < 0.2) clock += this.#pick([1, 700, 5000, lease, day]);
    else if (this.#random() < 0.5) clock = Math.max(clock, this.#storage.held.alarm ?? clock);
    vi.setSystemTime(clock);
    let event: Event;
    if (action < 0.35) event = await this.#request();
    else if (this.#runs.size === 0) {
      event = { ...none, op: 'begin', now: clock, due: clock - this.#pick([0, 0, 1, 700]) };
      await this.#begin(event.due);
    } else
      event =
        action < (this.#habit === 'reset' ? 0.55 : 0.95) ? await this.#finish(this.#pick([...this.#runs.keys()])) : await this.#reset();
    this.events.push(event);
    const rows = this.#storage.sql.exec('SELECT name, at, failures, resets FROM _syncline_schedule ORDER BY name').toArray();
    const table = rows.map(({ name, at, failures, resets }) => [names.indexOf(String(name)), Number(at), Number(failures), Number(resets)]);
    this.seen.push({ table, runs: [...this.#runs.keys()].sort(), alarm: this.#storage.held.alarm });
  }
}

test('the schedule table, the tasks under way, and the alarm are as the Lean definition says after every event', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('reportError', () => undefined);
  onTestFinished(() => void vi.useRealTimers().unstubAllGlobals());
  const scripts: Script[] = [];
  for (let seed = 0; seed < 200; seed += 1) {
    const script = new Script(seed);
    for (let step = 0; step < 50; step += 1) await script.step();
    scripts.push(script);
  }
  const expected = lean(
    'schedule',
    scripts.map(({ events }) => events),
  ) as Seen[][];
  for (const [index, { events, seen }] of scripts.entries())
    for (const [step, now] of seen.entries()) {
      const { alarm, ...then } = (expected[index] as Seen[])[step] as Seen;
      // The alarm being run is over only once every task it started ended
      const settled = now.runs.length === 0 || !['begin', 'finish'].includes(events[step]?.op as string);
      expect({ seed: index, events: events.slice(0, step + 1), ...now, ...(!settled && { alarm }) }).toEqual({
        seed: index,
        events: events.slice(0, step + 1),
        ...then,
        alarm,
      });
    }
  const rows = scripts.flatMap(({ seen }) => seen.flatMap(({ table }) => table));
  expect(rows.some(([, , failures]) => (failures as number) > 3)).toBe(true);
  // Three runs in a row cut off, and the day's wait after them
  expect(rows.some(([, , , resets]) => resets === 3)).toBe(true);
  expect(rows.some(([, , failures, resets]) => failures === 1 && resets === 2)).toBe(true);
});
