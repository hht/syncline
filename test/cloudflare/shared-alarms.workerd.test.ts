import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterAll, expect, test, vi } from 'vitest';
import { fannedOut } from '../worker/test-shared.ts';
import { alarmAfter } from '../worker/test-space.ts';

// Shared space schedule left alone: a server write changing no rows schedules no delivery, a restart keeps the hourly wakeup, and a reserved
// chore an earlier deploy left is dropped.

afterAll(() => fannedOut('quiet'));

const quiet = () => env.CABINET.getByName('quiet');

/** Head version, and how long until the next delivery to the shards is due. */
const state = () =>
  runInDurableObject(quiet(), (_, { storage }) => ({
    head: storage.sql.exec('SELECT max(version) AS version FROM _syncline_commit').one().version,
    deliverIn: Number(storage.sql.exec("SELECT at FROM _syncline_schedule WHERE name = 'syncline:deliver'").one().at) - Date.now(),
  }));

test.for([
  ['deleting a row that does not exist', () => quiet().withdraw('missing')],
  ['upserting the values a row already holds', () => quiet().publish('z1')],
] as const)('a server write changing no rows (%s) commits no version and leaves the hourly wakeup in place', async ([, write]) => {
  await quiet().publish('z1');
  await fannedOut('quiet');
  const { head } = await state();
  await write();
  // No delivery is made due; the hourly wakeup stays about an hour away
  expect(await state()).toEqual({ head, deliverIn: expect.toSatisfy((ms: number) => ms > 3_500_000) });
});

test('a server write every shard acknowledges leaves the hourly wakeup and the alarm as they were', async () => {
  await quiet().publish('z2');
  await fannedOut('quiet');
  const armed = () =>
    runInDurableObject(quiet(), async (_, { storage }) => ({
      alarm: await storage.getAlarm(),
      deliverAt: storage.sql.exec("SELECT at FROM _syncline_schedule WHERE name = 'syncline:deliver'").one().at,
    }));
  const before = await armed();
  // A wakeup rescheduled by the write would land later than this one.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await quiet().publish('z3');
  await fannedOut('quiet');
  expect(await armed()).toEqual(before);
});

/** When the delivery chore is due, in epoch ms. */
const deliverAt = () =>
  runInDurableObject(quiet(), (_, state) =>
    Number(state.storage.sql.exec("SELECT at FROM _syncline_schedule WHERE name = 'syncline:deliver'").one().at),
  );

test('a restart with every shard caught up keeps the hourly wakeup where it was', async () => {
  await quiet().publish('z4');
  await fannedOut('quiet');
  // Once delivered, the wakeup is an hour out
  await vi.waitFor(async () => expect(await deliverAt()).toBeGreaterThan(Date.now() + 3_500_000));
  const before = await deliverAt();
  // A start moving the wakeup would set it from the time it runs, which differs from this one.
  await new Promise((resolve) => setTimeout(resolve, 10));
  await expect(runInDurableObject(quiet(), (_, state) => state.abort('Reset'))).rejects.toThrow();
  expect(await deliverAt()).toBe(before);
});

test('a reserved chore this version no longer knows (left by an earlier deploy) is dropped when due without running anything', async () => {
  const delivery = await deliverAt();
  await runInDurableObject(quiet(), (_, state) => {
    state.storage.sql.exec("INSERT INTO _syncline_schedule (name, at, failures) VALUES ('syncline:retired', 0, 0)");
  });
  await alarmAfter(quiet(), 0);
  const left = await runInDurableObject(quiet(), (_, state) =>
    state.storage.sql.exec("SELECT name FROM _syncline_schedule WHERE name = 'syncline:retired'").toArray(),
  );
  expect(left).toEqual([]);
  // Not even the delivery, whose run would reschedule the wakeup
  expect(await deliverAt()).toBe(delivery);
});
