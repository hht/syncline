import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { test } from 'vitest';
import { deviceDefinitions } from '../../src/tables/device-definitions.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { eachHostile, expectTaken, refusal } from '../support/test-hostile.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// The length a text column declares, which Drizzle passes through unchecked: devices hold it as a 32-bit usize on the web.

const legal = (length: unknown) =>
  length === undefined || (Number.isInteger(length) && (length as number) >= 1 && (length as number) <= 2 ** 32 - 1);

test('a text length is a positive integer of at most 2^32 - 1, which device and cloud take as given, and anything else is refused', async () => {
  await eachHostile([2 ** 32 - 2, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1], async (length) => {
    const table = sqliteTable('file', { id: text().primaryKey(), code: text({ length: length as number }) });
    const names = /file\.code length must be a positive integer of at most 4294967295/;
    const definitions = () => {
      if (deviceDefinitions([table])[0]?.columns[1]?.length !== length) throw new Error('length changed');
    };
    expectTaken(await refusal(definitions), legal(length), names);
    expectTaken(await refusal(() => new Device(deviceStorage(), [table])), legal(length), names);
    expectTaken(await refusal(() => defineTables(cloudStorage(), [table])), legal(length), names);
  });
});
