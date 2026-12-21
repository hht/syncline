import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { lease } from '../../src/cloud/limits.ts';
import { reserved, Schedule } from '../../src/cloudflare/schedule.ts';
import { Upkeep } from '../../src/cloudflare/upkeep.ts';
import { flush, scheduleTable } from '../worker/test-schedule-table.ts';

// Syncline chores (reserved names) step through Chore instead of scheduled: the cases the schedule simulation's integrator tasks never reach.

const reported: unknown[] = [];
const failures: unknown[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
  reported.length = 0;
  failures.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * A schedule on an in-memory table whose alarm the platform never fires: tests call run themselves, with `chore` stepping `step`.
 * `alarms` lists every write of the alarm, null for a deletion.
 */
function choreSchedule() {
  const sql = scheduleTable();
  const alarms: (number | null)[] = [];
  const schedule = new Schedule({
    sql: sql as unknown as Pick<SqlStorage, 'exec'>,
    getAlarm: async () => alarms.at(-1) ?? null,
    setAlarm: async (at) => void alarms.push(Number(at)),
    deleteAlarm: async () => void alarms.push(null),
    sync: async () => undefined,
  });
  const entries = () => sql.exec('SELECT name, at, failures FROM _syncline_schedule ORDER BY name').toArray();
  const run = (step: () => Promise<boolean>) =>
    schedule.run(
      () => ({ run: step, retry: { base: 1000, max: 8000 }, failed: (error: unknown) => failures.push(error) }),
      () => undefined,
    );
  return { schedule, sql, alarms, entries, run };
}

const chore = `${reserved}step`;

test('an unfinished chore is due again at once, a finished one leaves the schedule, and a failing one doubles its wait up to its maximum and reports to failed', async () => {
  const { schedule, entries, run } = choreSchedule();
  const results = [true, false];
  const step = async () => results.shift() ?? false;
  schedule.by(chore, Date.now());
  await run(step);
  expect(entries()).toEqual([{ name: chore, at: Date.now(), failures: 0 }]);
  await run(step);
  expect(entries()).toEqual([]);
  schedule.by(chore, Date.now());
  const broken = new Error('step failed');
  for (const [failed, wait] of [1000, 2000, 4000, 8000, 8000].entries()) {
    await run(() => Promise.reject(broken));
    expect(entries()).toEqual([{ name: chore, at: Date.now() + wait, failures: failed + 1 }]);
    vi.setSystemTime(Date.now() + wait);
  }
  expect(failures).toEqual(Array(5).fill(broken));
  expect(reported).toEqual([]);
});

test('a due chore no longer registered (its feature removed) leaves the schedule without running', async () => {
  const { schedule, entries } = choreSchedule();
  schedule.by(chore, Date.now());
  await schedule.run(
    () => undefined,
    () => undefined,
  );
  expect(entries()).toEqual([]);
});

test('a chore that resets the object three times in a row reports to its own failed, and an integrator task that throws is reported', async () => {
  const { schedule, run } = choreSchedule();
  schedule.by(chore, Date.now());
  // A run that never finishes stands for one the reset cut; each restart finds the entry leased and due once the lease expires.
  for (let cut = 0; cut < 3; cut++) {
    void run(() => new Promise(() => undefined));
    await flush();
    vi.setSystemTime(Date.now() + lease);
  }
  await run(async () => false);
  expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining(`${chore} reset the object 3 times`) })]);
  expect(reported).toEqual([]);
  const thrown = new Error('task failed');
  schedule.by('task', Date.now());
  await schedule.run(
    () => undefined,
    () => Promise.reject(thrown),
  );
  expect(reported).toEqual([thrown]);
});

test('a chore no longer registered that reset the object three times waits a day, then leaves the schedule without running', async () => {
  const { schedule, entries } = choreSchedule();
  const run = () =>
    schedule.run(
      () => undefined,
      () => undefined,
    );
  schedule.by(chore, Date.now());
  // Registered while it ran: a run that never finishes stands for one a reset cut.
  for (let cut = 0; cut < 3; cut++) {
    void schedule.run(
      () => ({ run: () => new Promise(() => undefined), retry: { base: 1000, max: 8000 }, failed: () => undefined }),
      () => undefined,
    );
    await flush();
    vi.setSystemTime(Date.now() + lease);
  }
  await run();
  expect(entries()).toEqual([{ name: chore, at: Date.now() + 86_400_000, failures: 1 }]);
  vi.setSystemTime(Date.now() + 86_400_000);
  await run();
  expect(entries()).toEqual([]);
});

test('disown removes the task named, and throws naming a name that is not a string or starts with syncline:, leaving its entry', () => {
  const { schedule, entries } = choreSchedule();
  schedule.by(chore, 1000);
  schedule.own('task', 2000);
  expect(() => schedule.disown(chore)).toThrow(`Schedule name must not start with syncline:: ${chore}`);
  expect(() => schedule.disown(1 as unknown as string)).toThrow(new TypeError('Schedule name must be a string: 1'));
  schedule.disown('task');
  expect(entries()).toEqual([{ name: chore, at: 1000, failures: 0 }]);
});

test('of two tasks whose runs never finished, the one with fewer resets runs first, alone', async () => {
  const { schedule } = choreSchedule();
  // A run that never finishes stands for one a reset cut; the restart finds its entries leased and due once the lease ends.
  const cut = async () => {
    void schedule.run(
      () => undefined,
      () => new Promise<void>(() => undefined),
    );
    await flush();
    vi.setSystemTime(Date.now() + lease);
  };
  schedule.by('a', Date.now());
  schedule.by('b', Date.now());
  // Both run together and are cut: one reset each. Then `a`, first by name among equals, runs alone and is cut again.
  await cut();
  await cut();
  const ran: string[] = [];
  await schedule.run(
    () => undefined,
    (name) => void ran.push(name),
  );
  expect(ran).toEqual(['b']);
});

// Cloudflare bills each setAlarm as a row written, and every write to a space arms.
// @see https://developers.cloudflare.com/durable-objects/platform/pricing/
test('arming writes the alarm only when the earliest entry changed, and deletes it only when there is one', async () => {
  const { schedule, alarms } = choreSchedule();
  await schedule.arm();
  schedule.by('a', 5000);
  await schedule.arm();
  await schedule.arm();
  // A later entry leaves the earliest one where it is.
  schedule.by('b', 9000);
  await schedule.arm();
  schedule.cancel('a');
  await schedule.arm();
  schedule.cancel('b');
  await schedule.arm();
  await schedule.arm();
  expect(alarms).toEqual([5000, 9000, null]);
});

test('an upkeep step that keeps failing is tried again after a minute, then after waits doubling up to an hour', async () => {
  const { schedule, sql } = choreSchedule();
  const events: SynclineEvent[] = [];
  const query = (text: string, ...bindings: unknown[]) => sql.exec(text, ...(bindings as (string | number)[])).toArray();
  const upkeep = new Upkeep(query, ['CREATE INDEX broken ON missing (id)'], [], schedule, (event) => events.push(event), {
    truncation: { commitsOverLimit: () => false, truncate: () => false },
  });
  const waits: number[] = [];
  for (let failure = 0; failure < 8; failure += 1) {
    await schedule.run(
      (name) => upkeep.chore(name),
      () => undefined,
    );
    const at = schedule.when(`${reserved}upkeep`) ?? Number.NaN;
    waits.push((at - Date.now()) / 60_000);
    vi.setSystemTime(at);
  }
  expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  expect(events).toHaveLength(8);
});

/**
 * The alarm as workerd keeps it for a SQLite-backed object: from when the runtime takes up the run for a time until an alarm is set or
 * deleted, getAlarm reads none; a time before now is set to now; setting the time stored writes nothing and schedules nothing; and the
 * runtime drops the time it ran, so a run for a time that sets that same time is never followed by another (workerd #7915). `pending` is
 * the time the runtime runs next, null for none.
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L728-L848
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L669-L701 for the end of a run
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/io/actor-sqlite.c%2B%2B#L1010-L1112 for taking it up
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/util/sqlite-metadata.c%2B%2B#L23-L33
 * @see https://github.com/cloudflare/workerd/blob/v1.20261201.1/src/workerd/api/actor-state.c%2B%2B#L501
 * @see https://github.com/cloudflare/workerd/issues/7915
 */
function platformSchedule() {
  const sql = scheduleTable();
  const alarm = { stored: null as number | null, pending: null as number | null, running: false };
  const schedule = new Schedule({
    sql: sql as unknown as Pick<SqlStorage, 'exec'>,
    getAlarm: async () => (alarm.running ? null : alarm.stored),
    setAlarm: async (at) => {
      const time = Math.max(Number(at), Date.now());
      alarm.running = false;
      if (time !== alarm.stored) alarm.stored = alarm.pending = time;
    },
    deleteAlarm: async () => {
      alarm.running = false;
      alarm.stored = alarm.pending = null;
    },
    sync: async () => undefined,
  });
  /** The runtime takes up the pending run, returning its time. */
  const take = () => {
    const time = alarm.pending as number;
    alarm.pending = null;
    alarm.running = true;
    return time;
  };
  /** The runtime ends the run, after the handler returns: an alarm still unset since it took up the run is deleted. */
  const end = () => {
    if (alarm.running) alarm.stored = null;
    alarm.running = false;
  };
  return { schedule, sql, alarm, take, end };
}

// Each way work is left due at the time of the run in flight, all within the millisecond that run was set for.
test.for([
  'a chore left unfinished',
  'a write arming while the alarm runs',
  'a write arming after the runtime took up the run, before it starts',
  'a write arming after the run returns, before the runtime ends it',
  'a task due beside one whose run never finished',
] as const)('%s in the millisecond the alarm was set for arms a time the platform runs', async (path) => {
  const { schedule, sql, alarm, take, end } = platformSchedule();
  const write = async () => {
    schedule.by('write', Date.now());
    await schedule.arm();
  };
  if (path === 'a task due beside one whose run never finished')
    sql.exec("INSERT INTO _syncline_schedule (name, at, resets) VALUES ('cut', ?, 1), ('beside', ?, 0)", Date.now(), Date.now());
  else schedule.by(chore, Date.now());
  await schedule.arm();
  const time = take();
  if (path === 'a write arming after the runtime took up the run, before it starts') await write();
  const step = async () => {
    if (path === 'a write arming after the run returns, before the runtime ends it') return false;
    if (path !== 'a write arming while the alarm runs') return true;
    await write();
    return false;
  };
  await schedule.run(
    () => ({ run: step, retry: { base: 1000, max: 8000 }, failed: () => undefined }),
    () => undefined,
    time,
  );
  if (path === 'a write arming after the run returns, before the runtime ends it') await write();
  end();
  expect(sql.exec('SELECT min(at) AS at FROM _syncline_schedule').toArray()[0]?.at).toBeLessThanOrEqual(time);
  expect(alarm.pending).toBe(time + 1);
});

test('a time with a fraction, given or from a backoff base such as an exportDelay with one, is stored in whole milliseconds as the alarm holds it', async () => {
  const { schedule, entries } = choreSchedule();
  const later = Date.now() + 3_600_000 + 0.5;
  await schedule.own('timer', later);
  schedule.by(`${reserved}by`, later);
  schedule.ensure(`${reserved}ensure`, later);
  schedule.at(`${reserved}at`, later);
  schedule.by(`${reserved}failing`, Date.now());
  const failing = { run: () => Promise.reject(new Error('down')), retry: { base: 1.5, max: 10 }, failed: () => undefined };
  await schedule.run(
    () => failing,
    () => undefined,
  );
  expect(entries()).toHaveLength(5);
  expect(entries().filter(({ at }) => !Number.isInteger(at))).toEqual([]);
});
