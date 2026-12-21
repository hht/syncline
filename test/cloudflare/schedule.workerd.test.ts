import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { lease } from '../../src/cloud/limits.ts';
import { Schedule } from '../../src/cloudflare/schedule.ts';
import { eachHostile, refusal } from '../support/test-hostile.ts';
import { fannedOut } from '../worker/test-shared.ts';
import { alarmAfter, object, online, space, stamp } from '../worker/test-space.ts';
import type { TestCabinet, TestSpace } from '../worker/test-worker.ts';

test('executes scheduled callback when due, multiplexes with exports, skips cancelled tasks, and rejects syncline: prefix and lone surrogates', async () => {
  const { name, phone } = await online(1);
  const hour = 3_600_000;
  await object(name).remind('weekly', Date.now() + hour);
  await object(name).remind('dropped', Date.now() + hour);
  await object(name).forget('dropped');
  await expect(() => object(name).remind('syncline:export:stats', Date.now())).rejects.toThrow('syncline:');
  // Stored as-is and read back replaced, such a name would never match its own row again.
  await expect(() => object(name).remind('cut\uD800', Date.now())).rejects.toThrow('well-formed');
  // Cloudflare refuses an alarm at 0 or before: stored, the time would fail every start of the object.
  for (const at of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
    await expect(() => object(name).remind('soon', at)).rejects.toThrow('Schedule time must be epoch milliseconds of at least 1');
  phone.push(stamp);
  await phone.next();
  expect(Number(await object(name).alarmAt()) - Date.now()).toBeLessThanOrEqual(60_000);
  await alarmAfter(object(name), 60_000);
  expect(await object(name).exported()).toHaveLength(1);
  expect(await object(name).fired()).toEqual([]);
  expect(Number(await object(name).alarmAt()) - Date.now()).toBeGreaterThan(hour - 120_000);
  await alarmAfter(object(name), hour);
  expect(await object(name).fired()).toEqual(['weekly']);
  expect(await object(name).alarmAt()).toBeNull();
});

test('scheduling an entry writes no billed row when nothing changes (outright for the time it holds, or for no earlier a time), and one row when its time or backoff does', () =>
  runInDurableObject(object(space()), (_, { storage }) => {
    const cursors: { toArray(): unknown[]; rowsWritten: number }[] = [];
    const schedule = new Schedule({
      getAlarm: () => storage.getAlarm(),
      setAlarm: (at) => storage.setAlarm(at),
      deleteAlarm: () => storage.deleteAlarm(),
      sync: () => storage.sync(),
      sql: {
        exec: (query, ...bindings) => {
          const cursor = storage.sql.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      } as Pick<SqlStorage, 'exec'>,
    });
    // rowsWritten settles once a cursor is consumed.
    const written = () =>
      cursors.splice(0).reduce((rows, cursor) => {
        cursor.toArray();
        return rows + cursor.rowsWritten;
      }, 0);
    const name = 'syncline:probe';
    const rescheduled = (at: number) => {
      schedule.at(name, at);
      return { rows: written(), ...storage.sql.exec('SELECT at, failures, resets FROM _syncline_schedule WHERE name = ?', name).one() };
    };
    rescheduled(1000);
    expect(rescheduled(1000)).toEqual({ rows: 0, at: 1000, failures: 0, resets: 0 });
    expect(rescheduled(2000)).toEqual({ rows: 1, at: 2000, failures: 0, resets: 0 });
    // A backoff and a count of cut runs are cleared as before.
    storage.sql.exec('UPDATE _syncline_schedule SET failures = 3, resets = 2 WHERE name = ?', name);
    expect(rescheduled(2000)).toEqual({ rows: 1, at: 2000, failures: 0, resets: 0 });
    // Every start that finds a retired table waiting for its drop date calls ensure with that same date.
    schedule.by(name, 2000);
    schedule.ensure(name, 2000);
    schedule.by(name, 3000);
    expect(written()).toBe(0);
    schedule.ensure(name, 1000);
    expect(written()).toBe(1);
    schedule.cancel(name);
  }));

test('supports recurring tasks that reschedule themselves in scheduled callbacks', async () => {
  const { name } = await online(1);
  await object(name).remind('recurring', Date.now());
  await alarmAfter(object(name), 0);
  expect(await object(name).fired()).toEqual(['recurring']);
  await alarmAfter(object(name), 7 * 86_400_000);
  expect(await object(name).fired()).toEqual(['recurring', 'recurring']);
});

test('unscheduling a task and scheduling it again for the same time in one turn leaves the alarm at that time', async () => {
  const name = space();
  const at = Date.now() + 3_600_000;
  await object(name).remind('timer', at);
  await runInDurableObject(object(name), (instance) => {
    instance.forget('timer');
    instance.remind('timer', at);
  });
  expect(await object(name).alarmAt()).toBe(at);
});

// A run for a time that sets that same time is never followed by another (workerd #7915): both kinds of space hand the run's time to the
// schedule. runDurableObjectAlarm passes no time, so the alarm is called as the runtime calls it, with a time after the earliest entry's.
test.for([
  ['a private space', () => object(space())],
  ['a shared space', () => env.CABINET.getByName(`run-time-${space()}`)],
] as const)('the alarm of %s arms no earlier than a millisecond after the time it ran for', ([, stub]) =>
  runInDurableObject(stub() as DurableObjectStub<TestSpace | TestCabinet>, async (instance, { storage }) => {
    instance.remind('timer', Date.now() + 60_000);
    const scheduledTime = Date.now() + 120_000;
    await instance.alarm({ scheduledTime, isRetry: false, retryCount: 0 });
    expect(await storage.getAlarm()).toBe(scheduledTime + 1);
  }),
);

test('an actor reset during a chore keeps it scheduled: once the lease expires, the alarm runs it to completion', async () => {
  const { name, phone } = await online(1);
  await object(name).hangExports(true);
  phone.push(stamp);
  await phone.next();
  const running = alarmAfter(object(name), 60_000).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await runInDurableObject(object(name), (_, state) => state.abort('Reset')).catch(() => undefined);
  await running;
  await object(name).hangExports(false);
  expect(await object(name).alarmAt()).not.toBeNull();
  await alarmAfter(object(name), lease);
  expect(await object(name).exported()).toHaveLength(1);
});

/** Schedule table rows as { name: [at, failures] }. */
const entries = (name: string) =>
  runInDurableObject(object(name), (_, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec('SELECT name, at, failures FROM _syncline_schedule')
        .toArray()
        .map((row) => [String(row.name), [Number(row.at), Number(row.failures)]]),
    ),
  );

test('a task that resets the object before yielding keeps its lease: it runs again after the lease, not at once', async () => {
  const { name } = await online(1);
  await object(name).remind('reset', Date.now());
  const started = Date.now();
  await runDurableObjectAlarm(object(name)).catch(() => undefined);
  // The aborted object rejects calls until the runtime replaces it.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const [at, failures] = (await entries(name)).reset ?? [];
  expect(failures).toBe(-1);
  expect(at).toBeGreaterThanOrEqual(started + lease);
  expect(Number(await object(name).alarmAt())).toBeGreaterThanOrEqual(started + lease);
});

test('restarting the object keeps a lease orphaned by a reset instead of rescheduling the chore at once', async () => {
  const { name } = await online(1);
  const leasedUntil = Date.now() + lease;
  await runInDurableObject(object(name), (_, state) => {
    state.storage.sql.exec('DROP INDEX IF EXISTS "tag.note_id"');
    state.storage.sql.exec("INSERT OR REPLACE INTO _syncline_schedule (name, at, failures) VALUES ('syncline:upkeep', ?, -1)", leasedUntil);
  });
  await runInDurableObject(object(name), (_, state) => state.abort('restart')).catch(() => undefined);
  expect((await entries(name))['syncline:upkeep']).toEqual([leasedUntil, -1]);
});

test('an export leased together with a task that resets the object leaves that lease once a later write reschedules it', async () => {
  const { name } = await online(1);
  await object(name).importNotes([{ id: 'a', text: 'a' }]);
  await object(name).remind('reset', Date.now() + 3_600_000);
  await runInDurableObject(object(name), (_, state) => {
    state.storage.sql.exec('UPDATE _syncline_schedule SET at = ?', Date.now() - 1);
  });
  await runDurableObjectAlarm(object(name)).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await object(name).importNotes([{ id: 'b', text: 'b' }]);
  // Each export cut off with the reset runs alone, one per alarm.
  await alarmAfter(object(name), 120_000);
  await alarmAfter(object(name), 0);
  expect(await object(name).exported()).not.toEqual([]);
});

/** Leases the delivery entry of shared space `name` as a reset mid-run leaves it, with `resets` cut runs, then restarts the object. */
async function cutDelivery(name: string, resets: number) {
  await runInDurableObject(env.CABINET.getByName(name), (_, state) =>
    state.storage.sql.exec(
      "UPDATE _syncline_schedule SET at = ?, failures = -1, resets = ? WHERE name = 'syncline:deliver'",
      Date.now() + lease,
      resets,
    ),
  );
  await expect(runInDurableObject(env.CABINET.getByName(name), (_, state) => state.abort('Reset'))).rejects.toThrow();
  // The aborted object rejects calls until the runtime replaces it.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return runInDurableObject(env.CABINET.getByName(name), (_, state) =>
    state.storage.sql.exec("SELECT at, failures, resets FROM _syncline_schedule WHERE name = 'syncline:deliver'").one(),
  );
}

test('restarting with shards behind redelivers at once even if a reset left the delivery leased', async () => {
  // Stubs break once their object resets: fetch a fresh one per call.
  const leased = () => env.CABINET.getByName('leased');
  await leased().publish('r1');
  await fannedOut('leased');
  const behind = await runInDurableObject(leased(), (_, state) => state.storage.kv.get('syncline:fanout'));
  await leased().publish('r2');
  await fannedOut('leased');
  await runInDurableObject(leased(), (_, state) => state.storage.kv.put('syncline:fanout', behind));
  const { at } = await cutDelivery('leased', 1);
  expect(Number(at)).toBeLessThanOrEqual(Date.now());
  await alarmAfter(leased(), 0);
  await fannedOut('leased');
});

test('restarting with shards caught up clears the count of cut delivery runs, so resets that cut deliveries never pause them', async () => {
  await env.CABINET.getByName('cut').publish('c1');
  await fannedOut('cut');
  const { failures, resets } = await cutDelivery('cut', 2);
  expect([failures, resets]).toEqual([0, 0]);
});

/** Moves every entry past the lease and fires the alarm, tolerating a task that resets the object, then waits for the replacement. */
async function alarmPastLease(name: string) {
  await alarmAfter(object(name), lease).catch(() => undefined);
  // The aborted object rejects calls until the runtime replaces it.
  await new Promise((resolve) => setTimeout(resolve, 100));
}

test('a task due alongside one that resets the object completes on a following alarm instead of being cut off with it every time', async () => {
  const { name } = await online(1);
  await object(name).remind('reset', Date.now());
  await object(name).remind('innocent', Date.now());
  for (let alarm = 0; alarm < 3; alarm += 1) await alarmPastLease(name);
  expect(await object(name).fired()).toEqual(['innocent']);
  expect((await entries(name)).reset).toBeDefined();
});

test('a task that reset the object three times in a row waits a day before its next run, and rescheduling it does not bring it closer', async () => {
  const { name } = await online(1);
  await object(name).remind('reset', Date.now());
  for (let alarm = 0; alarm < 4; alarm += 1) await alarmPastLease(name);
  await object(name).remind('reset', Date.now());
  const paused = async () => {
    const [at = 0, failures = 0] = (await entries(name)).reset ?? [];
    return at - Date.now() > 23 * 3_600_000 && failures > 0;
  };
  expect(await paused()).toBe(true);
  // A day later it gets one more run, which resets the object again, and waits another day.
  await alarmAfter(object(name), 86_400_000).catch(() => undefined);
  await alarmPastLease(name);
  expect(await paused()).toBe(true);
});

/**
 * Schedules a task in a fresh object, returning the entries stored once the alarm is armed for the earliest, or the error refusing it;
 * leaves no alarm. Entries are read before yielding: a time already past fires the alarm, which leases or runs the task.
 */
const scheduling = (name: unknown, at: unknown) =>
  runInDurableObject(object(space()), async (instance: TestSpace, state) => {
    const entries = () => state.storage.sql.exec('SELECT name, at FROM _syncline_schedule WHERE name NOT LIKE ?', 'syncline:%').toArray();
    let stored: unknown;
    const refused = await refusal(async () => {
      instance.remind(name as string, at as number);
      stored = { entries: entries() };
      await state.blockConcurrencyWhile(async () => undefined);
      // Read in one turn after the alarm: armed for the earliest entry or, for a time already past, stored by Cloudflare as the moment
      // it was set
      const alarm = await state.storage.getAlarm();
      const { earliest } = state.storage.sql.exec('SELECT min(at) AS earliest FROM _syncline_schedule').one();
      if (earliest === null) expect(alarm).toBeNull();
      else if (Number(earliest) > Date.now()) expect(alarm).toBe(Number(earliest));
      else expect(alarm).toBeLessThanOrEqual(Date.now());
    });
    await state.storage.deleteAlarm();
    return refused ?? stored;
  });

const later = Date.now() + 3_600_000;

test('schedule stores a task under the name given, or throws naming the name', async () => {
  await eachHostile(['weekly', 'syncline:x', 'a\0b'], async (name) => {
    const outcome = await scheduling(name, later);
    if (typeof name === 'string' && name.isWellFormed() && !name.startsWith('syncline:'))
      expect(outcome).toMatchObject({ entries: [{ name, at: later }] });
    else expect(outcome).toMatch(/schedule name/i);
  });
});

test('schedule stores and arms a task at the time given, or throws naming the time', async () => {
  // Cloudflare truncates to whole milliseconds and refuses 0 and before, and refuses past 2262 (9,223,372,036,854 ms, in nanoseconds
  // the largest signed 64-bit integer): a fraction is stored truncated, as the alarm holds it.
  await eachHostile([later, later + 0.5, 0.5, 1, 1.5, 9_223_372_036_854, 9_223_372_036_855, 8.64e15], async (at) => {
    const outcome = await scheduling('weekly', at);
    if (typeof at === 'number' && at >= 1 && at <= 9_223_372_036_854)
      expect(outcome).toMatchObject({ entries: [{ name: 'weekly', at: Math.trunc(at) }] });
    else expect(outcome).toMatch(/schedule time/i);
  });
});
