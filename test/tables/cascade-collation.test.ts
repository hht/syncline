import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { deletion, left, pair, parent, rows, schema, tables } from '../support/test-cascades.ts';
import { Device } from '../support/test-device.ts';
import { write } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// A cascade deletes the rows referencing a deleted key byte for byte, as keys compare, whatever collation a referencing column of a table
// the app or the integrator created has.
// @see https://sqlite.org/datatype3.html#assigning_collating_sequences_from_sql

test('a cloud cascade, by a push or a server write, deletes only the rows referencing the deleted key byte for byte', () => {
  for (const by of ['push', 'mutate'] as const) {
    const storage = cloudStorage();
    for (const sql of schema) storage.sql.exec(sql);
    const space = new Space(storage, tables);
    for (const sql of rows) storage.sql.exec(sql);
    if (by === 'push') space.push(deletion);
    else
      space.mutate((tx) => {
        tx.delete(parent, { id: 'A' });
        tx.delete(pair, { a: 'A', b: 'B' });
      });
    expect({ by, ...left((sql) => storage.sql.exec(sql).toArray()) }).toEqual({ by, single: ['s2'], double: ['d2'] });
  }
});

test('a device cascade deletes only the rows referencing the deleted key byte for byte', async () => {
  const storage = deviceStorage(...schema);
  const device = new Device(storage, tables);
  await write(device, async (tx) => {
    for (const sql of rows) await tx.run(sql);
  });
  await write(device, async (tx) => {
    await tx.delete(parent).where(eq(parent.id, 'A'));
    await tx.delete(pair).where(and(eq(pair.a, 'A'), eq(pair.b, 'B')));
  });
  expect(left((sql) => storage.sql.exec(sql).toArray())).toEqual({ single: ['s2'], double: ['d2'] });
  device.close();
});
