import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test, vi } from 'vitest';
import { Device, Space } from '../../support/test-checksum.ts';
import { withFakeTimers } from '../../support/test-drive.ts';
import { captureReported } from '../../support/test-errors.ts';
import { unchunked } from '../../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../../support/test-storage.ts';

// A verification the database changes under ends without a result and asks for a smaller segment next.

const note = sqliteTable('note', { id: text().primaryKey() });
const createNote = 'CREATE TABLE note (id TEXT PRIMARY KEY)';

test('a received change landing between the steps of a verification ends it without a result, and the next segment asks for half its rows', () =>
  withFakeTimers(async () => {
    const cloud = cloudStorage(createNote);
    const space = new Space(cloud, [note]);
    space.mutate((tx) => tx.insert(note, { id: 'n0' }));
    cloud.sql.exec("WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 999) INSERT INTO note SELECT 'n' || i FROM s");
    const device = new Device(deviceStorage(createNote), [note]);
    await device.private.receive(space.pull({ ...device.private.pullRequest(), checksum: '' }, unchunked));
    const reported = captureReported();
    // Verifying 1,000 rows takes several steps, which yield: the change lands between two of them
    const verifying = device.private.verify();
    await device.private.receive(space.mutate((tx) => tx.insert(note, { id: 'late' })));
    expect(await verifying).toBeUndefined();
    vi.setSystemTime(Date.now() + 60_000);
    expect([device.private.pullRequest().checksumRows, reported]).toEqual([500, []]);
  }, ['Date']));
