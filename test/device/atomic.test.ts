import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { Device } from '../support/test-device.ts';
import { pulled, upload, write } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Atomic column groups: a local write changing any column of a group uploads the whole group, so under the cloud's column-level
// last-write-wins every group ends as one write left it, on the cloud and on every device.

const measure = sqliteTable('measure', {
  id: text().primaryKey(),
  weight: integer(),
  unit: text(),
  height: integer(),
  scale: text(),
  note: text(),
});
const createMeasure = 'CREATE TABLE measure (id TEXT PRIMARY KEY, weight INTEGER, unit TEXT, height INTEGER, scale TEXT, note TEXT)';
const groups = [
  [measure.weight, measure.unit],
  [measure.height, measure.scale],
];
type Row = typeof measure.$inferSelect;

/** A cloud holding measure m1 (10 KG, 170 CM) and devices installed from it, grouping columns as `atomic` says. */
async function opened(count: number, atomic = groups) {
  const cloud = cloudStorage(createMeasure);
  const space = new Space(cloud, [measure]);
  space.mutate((tx) => tx.insert(measure, { id: 'm1', weight: 10, unit: 'KG', height: 170, scale: 'CM', note: 'a' }));
  const devices = await Promise.all(
    Array.from({ length: count }, async () => {
      const storage = deviceStorage(createMeasure);
      const device = new Device(storage, [measure], { atomic });
      await device.private.receive(pulled(space, device));
      return { device, storage };
    }),
  );
  const rows = () => [cloud, ...devices.map(({ storage }) => storage)].map((storage) => drizzle(storage).select().from(measure).all());
  return { space, devices, rows };
}

const set = (device: Device, values: Partial<Row>) => write(device, (tx) => tx.update(measure).set(values).where(eq(measure.id, 'm1')));

/** Uploads each device's pending writes in the order given, every device online. */
async function settle(space: Space, devices: Device[], order: Device[]) {
  for (const from of order) await upload(space, from, devices);
}

/** Two devices write `writes` concurrently, then upload in `order`; returns the row on the cloud and on both devices. */
async function raced(writes: Partial<Row>[], order: number[], atomic = groups) {
  const { space, devices, rows } = await opened(2, atomic);
  const phones = devices.map(({ device }) => device);
  for (const [index, values] of writes.entries()) await set(phones[index] as Device, values);
  await settle(
    space,
    phones,
    order.map((index) => phones[index] as Device),
  );
  return rows();
}

/** Row m1 on the cloud and on two devices, holding `values` over what the cloud started with. */
const everywhere = (values: Partial<Row>) => {
  const row = [{ id: 'm1', weight: 10, unit: 'KG', height: 170, scale: 'CM', note: 'a', ...values }];
  return [row, row, row];
};

test('a write changing one column of a group uploads the group: a concurrent write to the other column does not mix with it', async () => {
  const writes = [{ weight: 20, unit: 'LBS' }, { weight: 30 }];
  expect(await raced(writes, [0, 1])).toEqual(everywhere({ weight: 30, unit: 'KG' }));
  expect(await raced(writes, [1, 0])).toEqual(everywhere({ weight: 20, unit: 'LBS' }));
});

test('without a group, the same writes mix: each column keeps the later write to it', async () => {
  expect(await raced([{ weight: 20, unit: 'LBS' }, { weight: 30 }], [0, 1], [])).toEqual(everywhere({ weight: 30, unit: 'LBS' }));
});

test('a write changing only the unit carries the weight it was read with, whichever write arrives last', async () => {
  const writes = [{ unit: 'LBS' }, { weight: 30 }];
  expect(await raced(writes, [0, 1])).toEqual(everywhere({ weight: 30, unit: 'KG' }));
  expect(await raced(writes, [1, 0])).toEqual(everywhere({ weight: 10, unit: 'LBS' }));
});

test('concurrent writes to two groups of one row, or to a column outside them, are all kept', async () => {
  const { space, devices, rows } = await opened(3);
  const phones = devices.map(({ device }) => device);
  await set(phones[0] as Device, { weight: 30 });
  await set(phones[1] as Device, { scale: 'IN' });
  await set(phones[2] as Device, { note: 'b' });
  await settle(space, phones, phones);
  const row = { id: 'm1', weight: 30, unit: 'KG', height: 170, scale: 'IN', note: 'b' };
  expect(rows()).toEqual([[row], [row], [row], [row]]);
});

type Left = { weight?: [number | null, string | null]; height?: [number | null, string | null] };

/** What a write left each group it changed as, from the row before and after it. */
const leftBy = (before: Row, after: Row): Left => ({
  ...((before.weight !== after.weight || before.unit !== after.unit) && { weight: [after.weight, after.unit] }),
  ...((before.height !== after.height || before.scale !== after.scale) && { height: [after.height, after.scale] }),
});

/** A device write: which device, and the values it gives some columns of one group. */
const change = fc.record({
  device: fc.integer({ min: 0, max: 2 }),
  values: fc.oneof(
    fc
      .record({ weight: fc.integer({ min: 1, max: 3 }), unit: fc.constantFrom('KG', 'LBS') }, { requiredKeys: [] })
      .filter((values) => Object.keys(values).length > 0),
    fc
      .record({ height: fc.integer({ min: 1, max: 3 }), scale: fc.constantFrom('CM', 'IN') }, { requiredKeys: [] })
      .filter((values) => Object.keys(values).length > 0),
  ),
});

test('however writes from three devices interleave with uploads, each group ends as the last uploaded write changing it left it', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.tuple(change, fc.boolean()), { maxLength: 12 }), async (steps) => {
      const { space, devices, rows } = await opened(3);
      const phones = devices.map(({ device }) => device);
      const read = (index: number) =>
        drizzle((devices[index] as (typeof devices)[number]).storage)
          .select()
          .from(measure)
          .all()[0] as Row;
      // What each device's pending writes left their group as, read on the device right after each write, in upload order.
      const pending: Left[][] = [[], [], []];
      const expected = { weight: [10, 'KG'], height: [170, 'CM'] } as Record<'weight' | 'height', [number | null, string | null]>;
      const send = async (index: number) => {
        for (const left of pending[index] ?? []) Object.assign(expected, left);
        pending[index] = [];
        await upload(space, phones[index] as Device, phones);
      };
      for (const [{ device, values }, uploads] of steps) {
        const before = read(device);
        await set(phones[device] as Device, values);
        const left = leftBy(before, read(device));
        if (Object.keys(left).length > 0) pending[device]?.push(left);
        if (uploads) await send(device);
      }
      for (const index of [0, 1, 2]) await send(index);
      const [cloud, ...others] = rows();
      for (const other of others) expect(other).toEqual(cloud);
      const [row] = cloud ?? [];
      expect([row?.weight, row?.unit]).toEqual(expected.weight);
      expect([row?.height, row?.scale]).toEqual(expected.height);
    }),
  );
});
