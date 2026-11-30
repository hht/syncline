import { integer, sqliteTable } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import { Device, Space } from '../../support/test-checksum.ts';
import { withFakeTimers } from '../../support/test-drive.ts';
import { cloudStorage, deviceStorage } from '../../support/test-storage.ts';

// How many rows the device asks to verify in one range: a range the database changed during is halved, and each matched range doubles
// it again, up to the 20,000 rows the cloud caps a range at.

const entry = sqliteTable('entry', { n: integer().primaryKey() });
const create = 'CREATE TABLE entry (n INTEGER PRIMARY KEY)';

test('each matched range doubles the range size a mutation halved, up to 20,000 rows, within the same round', () =>
  withFakeTimers(async () => {
    const cloud = cloudStorage(create);
    const space = new Space(cloud, [entry]);
    cloud.sql.exec('WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 30000) INSERT INTO entry SELECT i FROM s');
    const device = new Device(deviceStorage(create), [entry]);
    const pull = () => device.private.receive(space.pull(device.private.pullRequest(), 1_000_000));
    for (let step = 0; step === 0 || device.private.behind(); step += 1) {
      if (step > 20) throw new Error('Download exceeded 20 steps');
      await pull();
    }
    const verifying = device.private.verify();
    space.mutate((tx) => tx.insert(entry, { n: 30_001 }));
    await pull();
    expect(await verifying).toBeUndefined();
    vi.setSystemTime(Date.now() + 60_000);
    const sizes: (number | undefined)[] = [];
    for (let range = 0; range < 3; range += 1) {
      const request = device.private.pullRequest();
      sizes.push(request.checksumRows);
      await device.private.receive(space.pull(request, 1_000_000));
      expect(await device.private.verify()).toBe(true);
    }
    // 30,001 rows: 10,000 and 20,000 rows match, and the last range holds the one row left.
    expect(sizes).toEqual([10_000, 20_000, 20_000]);
    expect(device.private.behind()).toBe(false);
  }, ['Date']));
