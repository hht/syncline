import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Device, Space } from '../support/test-checksum.ts';
import { captureReported } from '../support/test-errors.ts';
import { pulled } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage, failOnce, injectedError } from '../support/test-storage.ts';

// Cloud value incompatible with device column (types diverge across sides): row stored in _syncline_unknown and reported;
// if cloud later modifies or deletes this row, stored copy is cleared.

const workbookWithRuns = sqliteTable('workbook', { id: text().primaryKey(), note: text(), runs: integer() });
const createWorkbook = 'CREATE TABLE workbook (id TEXT PRIMARY KEY, note TEXT, runs INTEGER)';

const rows = (storage: ReturnType<typeof deviceStorage>, table: string) =>
  storage.sql.exec(`SELECT * FROM "${table}" ORDER BY id`).toArray();

/** Cloud inserts these rows; device uses STRICT table where runs accepts only integers. */
function seeded(insert: string) {
  const cloud = cloudStorage(createWorkbook);
  const space = new Space(cloud, [workbookWithRuns]);
  cloud.sql.exec(insert);
  const storage = deviceStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY NOT NULL, note TEXT, runs INTEGER) STRICT');
  return { cloud, space, storage, device: new Device(storage, [workbookWithRuns]) };
}

test('cloud value incompatible with device column (types diverge): row stored in _syncline_unknown and reported, receive takes effect, checksum matches', async () => {
  const { space, storage, device } = seeded("INSERT INTO workbook VALUES ('w1', 'stamp', 'abc'), ('w2', 'brick wall', 3)");
  const reported = captureReported();
  await device.private.receive(space.pull({ ...device.private.pullRequest(), checksum: '' }, 1_000_000_000));
  expect(device.private.cookie()).toEqual(space.head());
  expect(rows(storage, 'workbook')).toEqual([{ id: 'w2', note: 'brick wall', runs: 3, _extra: null }]);
  expect(storage.sql.exec('SELECT name, row FROM _syncline_unknown').toArray()).toEqual([
    { name: 'workbook', row: '{"id":"w1","note":"stamp","runs":"abc"}' },
  ]);
  expect(reported).toHaveLength(1);
  expect(await device.private.verify()).toBe(true);
});

test('incompatible row modified or deleted by cloud later: single writes and batch apply both clear stored copy, upgrade does not restore stale value', async () => {
  const { space, storage, device } = seeded(
    "INSERT INTO workbook VALUES ('w1', 'stamp', 'abc'), ('w2', 'brick wall', 3), ('w3', 'doorbell', 'xyz')",
  );
  captureReported();
  await device.private.receive(pulled(space, device));
  expect(storage.sql.exec('SELECT count(*) AS n FROM _syncline_unknown').toArray()).toEqual([{ n: 2 }]);
  // Sequential write: delete w1
  space.mutate((tx) => tx.delete(workbookWithRuns, { id: 'w1' }));
  await device.private.receive(pulled(space, device));
  // Staged batch apply: update w3 and w2, pulled in two chunks
  space.mutate((tx) => tx.update(workbookWithRuns, { id: 'w3', runs: 7 }));
  space.mutate((tx) => tx.update(workbookWithRuns, { id: 'w2', runs: 4 }));
  for (let pulled = space.pull(device.private.pullRequest(), 1); ; pulled = space.pull(device.private.pullRequest(), 1)) {
    expect(await device.private.receive(pulled)).toBe(true);
    if ('cookie' in pulled) break;
  }
  expect(storage.sql.exec('SELECT name, row FROM _syncline_unknown').toArray()).toEqual([]);
  expect(rows(storage, 'workbook')).toEqual([
    { id: 'w2', note: 'brick wall', runs: 4, _extra: null },
    { id: 'w3', note: 'doorbell', runs: 7, _extra: null },
  ]);
});

test('a chunked full pull replaces the retained rows of a table the device does not declare: rows the cloud no longer has are gone', async () => {
  const tag = sqliteTable('tag', { id: text().primaryKey() });
  const cloud = cloudStorage(createWorkbook, 'CREATE TABLE tag (id TEXT PRIMARY KEY)');
  const space = new Space(cloud, [workbookWithRuns, tag]);
  space.mutate((tx) => {
    tx.insert(workbookWithRuns, { id: 'w1', note: 'stamp', runs: 1 });
    tx.insert(tag, { id: 't1' });
    tx.insert(tag, { id: 't2' });
  });
  const storage = deviceStorage(createWorkbook);
  const device = new Device(storage, [workbookWithRuns]);
  await device.private.receive(pulled(space, device));
  const retained = () => storage.sql.exec('SELECT name, row FROM _syncline_unknown ORDER BY row').toArray();
  expect(retained()).toEqual([
    { name: 'tag', row: '{"id":"t1"}' },
    { name: 'tag', row: '{"id":"t2"}' },
  ]);
  space.mutate((tx) => tx.delete(tag, { id: 't2' }));
  await device.private.resync();
  let chunks = 0;
  for (let pulled = space.pull(device.private.pullRequest(), 1); ; pulled = space.pull(device.private.pullRequest(), 1)) {
    expect(await device.private.receive(pulled)).toBe(true);
    chunks += 1;
    if ('cookie' in pulled) break;
  }
  expect(chunks).toBeGreaterThan(1);
  expect(retained()).toEqual([{ name: 'tag', row: '{"id":"t1"}' }]);
  expect(rows(storage, 'workbook')).toEqual([{ id: 'w1', note: 'stamp', runs: 1, _extra: null }]);
});

test('retiring a table the device never declared drops its retained rows, whatever case the retired name is spelled in', async () => {
  const tag = sqliteTable('tag', { id: text().primaryKey() });
  const cloud = cloudStorage(createWorkbook, 'CREATE TABLE tag (id TEXT PRIMARY KEY)');
  const space = new Space(cloud, [workbookWithRuns, tag]);
  space.mutate((tx) => tx.insert(tag, { id: 't1' }));
  const storage = deviceStorage(createWorkbook);
  const device = new Device(storage, [workbookWithRuns]);
  await device.private.receive(pulled(space, device));
  expect(storage.sql.exec('SELECT name FROM _syncline_unknown').toArray()).toEqual([{ name: 'tag' }]);
  device.close();
  new Device(storage, [workbookWithRuns], { retired: ['TAG'] }).close();
  expect(storage.sql.exec('SELECT name FROM _syncline_unknown').toArray()).toEqual([]);
});

test('synced row receives incompatible cloud update: primary key exists in only one place, checksum matches without triggering redownload', async () => {
  const { cloud, space, storage, device } = seeded("INSERT INTO workbook VALUES ('w1', 'stamp', 3), ('w2', 'brick wall', 4)");
  captureReported();
  await device.private.receive(pulled(space, device));
  // Cloud updates w1 runs to value incompatible with device INTEGER column (cloud is non-STRICT)
  space.mutate((tx) => tx.update(workbookWithRuns, { id: 'w1', note: 'stamp updated' }));
  cloud.sql.exec("UPDATE workbook SET runs = 'abc' WHERE id = 'w1'");
  await device.private.receive(space.pull({ ...device.private.pullRequest(), checksum: '' }, 1_000_000_000));
  const synced = storage.sql.exec("SELECT id FROM workbook WHERE id = 'w1'").toArray().length;
  const unknown = storage.sql.exec('SELECT name FROM _syncline_unknown WHERE row LIKE \'%"w1"%\'').toArray().length;
  const matched = await device.private.verify();
  const { ranges } = device.private.pullRequest();
  expect(
    { copies: synced + unknown, matched, ranges },
    `w1 has ${synced} in synced table, ${unknown} in _syncline_unknown; checksum ${matched ? 'matches' : 'mismatches'}`,
  ).toEqual({ copies: 1, matched: true, ranges: undefined });
});

/**
 * Device workbook table does not yet have runs (id is primary key of type key): syncs from cloud (rows inserted),
 * storing runs in _extra; then alters table to add runs INTEGER as in app upgrade. Returns cloud space and device storage.
 */
async function upgraded(key: 'TEXT' | 'INTEGER', rows: string, options = 'STRICT') {
  const id = key === 'TEXT' ? text().primaryKey() : integer().primaryKey();
  const cloud = cloudStorage(`CREATE TABLE workbook (id ${key} PRIMARY KEY, note TEXT, runs INTEGER)`);
  const declared = sqliteTable('workbook', { id, note: text(), runs: integer() });
  const space = new Space(cloud, [declared]);
  cloud.sql.exec(`INSERT INTO workbook VALUES ${rows}`);
  const storage = deviceStorage(`CREATE TABLE workbook (id ${key} PRIMARY KEY NOT NULL, note TEXT) ${options}`);
  const before = new Device(storage, [
    sqliteTable('workbook', { id: key === 'TEXT' ? text().primaryKey() : integer().primaryKey(), note: text() }),
  ]);
  await before.private.receive(pulled(space, before));
  storage.sql.exec('ALTER TABLE workbook ADD COLUMN runs INTEGER');
  return { space, storage, declared };
}

test('upgrade declares column previously stored in _extra with incompatible values: compatible restored, incompatible stays in _extra and reported, database opens normally', async () => {
  const { space, storage, declared } = await upgraded('TEXT', "('w1', 'stamp', 'abc'), ('w2', 'brick wall', 3)");
  const reported = captureReported();
  new Device(storage, [declared]);
  expect(rows(storage, 'workbook')).toEqual([
    { id: 'w1', note: 'stamp', runs: null, _extra: '{"runs":"abc"}' },
    { id: 'w2', note: 'brick wall', runs: 3, _extra: null },
  ]);
  expect(reported).toEqual([expect.stringContaining('runs')]);
  // Reopening proceeds normally (no re-migration, no re-reporting); values in _extra still included in checksum, matching cloud
  const after = new Device(storage, [declared]);
  expect(reported).toHaveLength(1);
  await after.private.receive(space.pull({ ...after.private.pullRequest(), checksum: '' }, 1_000_000_000));
  expect(await after.private.verify()).toBe(true);
});

test.for([
  [
    'an integer primary key, whose rowid includes 0 and negative numbers (does not start after rowid 0)',
    'INTEGER',
    "(-1, 'a', 5), (0, 'b', 6), (1, 'c', 'abc'), (2, 'd', 7)",
    'STRICT',
    [
      { id: -1, runs: 5, _extra: null },
      { id: 0, runs: 6, _extra: null },
      { id: 1, runs: null, _extra: '{"runs":"abc"}' },
      { id: 2, runs: 7, _extra: null },
    ],
  ],
  [
    'a table the app created WITHOUT ROWID, read by primary key',
    'TEXT',
    "('w1', 'a', 'abc'), ('w2', 'b', 4)",
    'STRICT, WITHOUT ROWID',
    [
      { id: 'w1', runs: null, _extra: '{"runs":"abc"}' },
      { id: 'w2', runs: 4, _extra: null },
    ],
  ],
] as const)('migrating _extra row by row during upgrade: %s', async ([, key, values, options, expected]) => {
  const { storage, declared } = await upgraded(key, values, options);
  // A download small enough to land in place keeps the table the app created
  expect(storage.sql.exec("SELECT sql FROM sqlite_master WHERE name = 'workbook'").toArray()).toEqual([
    { sql: expect.stringMatching(new RegExp(`\\) ${options}$`)) },
  ]);
  const reported = captureReported();
  new Device(storage, [declared]);
  expect(storage.sql.exec('SELECT id, runs, _extra FROM workbook ORDER BY id').toArray()).toEqual(expected);
  expect(reported).toEqual([expect.stringContaining('has 1 row(s)')]);
});

test('migrating _extra row by row during upgrade: row with integer primary key at Number.MIN_SAFE_INTEGER migrated to column', async () => {
  const min = Number.MIN_SAFE_INTEGER;
  const { storage, declared } = await upgraded('INTEGER', `(${min}, 'min', 5), (1, 'bad', 'abc')`);
  captureReported();
  new Device(storage, [declared]);
  expect(storage.sql.exec('SELECT runs, _extra FROM workbook WHERE id = ?', min).toArray()).toEqual([{ runs: 5, _extra: null }]);
});

test('migrating _extra row by row during upgrade: exceeding one batch (1000 rows) resumes from last rowid of previous batch without loss or duplication', async () => {
  const values = Array.from({ length: 2500 }, (_, index) => `(${index - 1200}, 'n', ${index === 7 ? "'abc'" : index})`).join(', ');
  const { storage, declared } = await upgraded('INTEGER', values);
  const reported = captureReported();
  new Device(storage, [declared]);
  expect(storage.sql.exec('SELECT count(*) AS moved FROM workbook WHERE runs IS NOT NULL AND _extra IS NULL').toArray()).toEqual([
    { moved: 2499 },
  ]);
  expect(reported).toEqual([expect.stringContaining('has 1 row(s)')]);
});

test('rows that still do not fit stay retained on reopen, unrewritten, reported once per table; a row that fits again is restored', async () => {
  const { space, storage, device } = seeded("INSERT INTO workbook VALUES ('w1', 'stamp', 'abc'), ('w2', 'lid', 'def'), ('w3', 'box', 4)");
  const reported = captureReported();
  await device.private.receive(pulled(space, device));
  device.close();
  const retained = () => storage.sql.exec('SELECT seq, key FROM _syncline_unknown ORDER BY seq').toArray();
  const before = retained();
  reported.length = 0;
  new Device(storage, [workbookWithRuns]).close();
  expect(retained()).toEqual(before);
  expect(reported).toEqual([expect.stringMatching(/^syncline: 2 row\(s\) in workbook do not fit the local columns, still retained: /)]);
  // The row becomes one the column holds: retained in storage until now, the next open restores it alone
  storage.sql.exec(`UPDATE _syncline_unknown SET row = '{"id":"w2","note":"lid","runs":5}' WHERE key = '{"id":"w2"}'`);
  new Device(storage, [workbookWithRuns]).close();
  expect(rows(storage, 'workbook').map(({ id, runs }) => ({ id, runs }))).toEqual([
    { id: 'w2', runs: 5 },
    { id: 'w3', runs: 4 },
  ]);
  expect(retained()).toEqual([before[0]]);
});

test('an open interrupted while restoring retained rows leaves them all retained and none restored', async () => {
  const { space, storage, device } = seeded("INSERT INTO workbook VALUES ('w1', 'stamp', 'abc'), ('w2', 'lid', 'def')");
  captureReported();
  await device.private.receive(pulled(space, device));
  device.close();
  storage.sql.exec(`UPDATE _syncline_unknown SET row = json_set(row, '$.runs', 7)`);
  failOnce(storage, 'DELETE FROM _syncline_unknown');
  expect(() => new Device(storage, [workbookWithRuns])).toThrow(injectedError);
  expect(storage.sql.exec('SELECT count(*) AS n FROM _syncline_unknown').toArray()).toEqual([{ n: 2 }]);
  expect(rows(storage, 'workbook')).toEqual([]);
});

/** Whole pull in chunks of `chars` characters, so landing reads staged rows back. */
async function pullAll(space: Space, device: Device, chars: number) {
  for (let step = 0; ; step += 1) {
    if (step > 1000) throw new Error('pull did not complete');
    const result = space.pull(device.private.pullRequest(), chars);
    expect(await device.private.receive(result)).toBe(true);
    if ('cookie' in result) return;
  }
}

test('landing staged rows of tables the device does not declare, or that hold retained rows, keeps every row however many there are', async () => {
  const tag = sqliteTable('tag', { id: text().primaryKey(), name: text() });
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(5, '0')}`);
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 2500 }),
      fc.integer({ min: 1, max: 1500 }),
      fc.integer({ min: 0, max: 1500 }),
      fc.integer({ min: 20_000, max: 200_000 }),
      async (tags, unfit, later, chars) => {
        captureReported();
        const cloud = cloudStorage(createWorkbook, 'CREATE TABLE tag (id TEXT PRIMARY KEY, name TEXT)');
        const space = new Space(cloud, [workbookWithRuns, tag]);
        space.mutate((tx) => {
          for (const id of ids('t', tags)) tx.insert(tag, { id, name: 'lid' });
        });
        // Values the device column cannot hold, which server writes refuse
        for (const id of ids('u', unfit)) cloud.sql.exec("INSERT INTO workbook VALUES (?, 'stamp', 'abc')", id);
        const storage = deviceStorage('CREATE TABLE workbook (id TEXT PRIMARY KEY NOT NULL, note TEXT, runs INTEGER) STRICT');
        const device = new Device(storage, [workbookWithRuns]);
        await pullAll(space, device, chars);
        // An incremental pull in chunks: workbook holds retained rows, so its staged rows land one by one too
        space.mutate((tx) => {
          for (const id of ids('w', later)) tx.insert(workbookWithRuns, { id, note: 'box', runs: 1 });
          for (const id of ids('v', later)) tx.insert(tag, { id, name: 'brick' });
        });
        await pullAll(space, device, chars);
        const synced = storage.sql.exec('SELECT id FROM workbook ORDER BY id').toArray();
        expect(synced).toEqual(ids('w', later).map((id) => ({ id })));
        const retained = storage.sql
          .exec("SELECT name, json_extract(key, '$.id') AS id FROM _syncline_unknown ORDER BY name, id")
          .toArray();
        expect(retained).toEqual([
          ...[...ids('t', tags), ...ids('v', later)].map((id) => ({ name: 'tag', id })),
          ...ids('u', unfit).map((id) => ({ name: 'workbook', id })),
        ]);
      },
    ),
    { numRuns: 12 },
  );
});
