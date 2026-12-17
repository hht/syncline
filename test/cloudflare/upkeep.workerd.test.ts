import { runInDurableObject } from 'cloudflare:test';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Transaction } from 'syncline/cloudflare';
import { expect, test, vi } from 'vitest';
import type { SynclineEvent } from '../../src/cloud/events.ts';
import { evolve, nextDrop, retiredGrace } from '../../src/cloud/evolution.ts';
import { Schedule } from '../../src/cloudflare/schedule.ts';
import { Upkeep } from '../../src/cloudflare/upkeep.ts';
import type { Storage } from '../../src/sqlite/storage.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { fillCommits } from '../worker/test-reads.ts';
import { object, online, pull, space } from '../worker/test-space.ts';
import { note, type TestSpace } from '../worker/test-worker.ts';

// Deferred maintenance on object open: drops retired tables past grace period and builds missing foreign-key indexes via alarms.

/** Executes SQL in the Durable Object and returns the resulting rows. */
const sql = (name: string, query: string, ...bindings: unknown[]) =>
  runInDurableObject(object(name), (_: TestSpace, state) => state.storage.sql.exec(query, ...bindings).toArray());

const has = async (name: string, schema: string) => (await sql(name, 'SELECT 1 FROM sqlite_schema WHERE name = ?', schema)).length > 0;

/** Restarts the Durable Object actor to force reconstruction on the next invocation. */
async function restart(name: string) {
  await expect(runInDurableObject(object(name), (_, state) => state.abort('Restart'))).rejects.toThrow();
}

test('builds missing foreign key indexes during alarms instead of blocking object open', async () => {
  const { name } = await online(1);
  await sql(name, 'DROP INDEX "tag.note_id"');
  await restart(name);
  expect(await has(name, 'tag.note_id')).toBe(false);
  await vi.waitFor(async () => expect(await has(name, 'tag.note_id')).toBe(true));
});

test('drops retired tables past grace period in alarms while scheduling future alarms for pending tables', async () => {
  const { name } = await online(1);
  await sql(name, 'CREATE TABLE archived (id TEXT PRIMARY KEY) WITHOUT ROWID');
  await sql(name, 'CREATE TABLE draft (id TEXT PRIMARY KEY) WITHOUT ROWID');
  // draft reaches grace period in one hour.
  const hour = 3_600_000;
  await sql(
    name,
    'INSERT INTO _syncline_retired VALUES (?, ?), (?, ?)',
    'archived',
    Date.now() - retiredGrace,
    'draft',
    Date.now() - retiredGrace + hour,
  );
  await restart(name);
  expect(await has(name, 'archived')).toBe(true);
  await vi.waitFor(async () => expect(await has(name, 'archived')).toBe(false));
  expect(await has(name, 'draft')).toBe(true);
  expect(Number(await object(name).alarmAt()) - Date.now()).toBeGreaterThan(hour - 60_000);
});

test('a retired column stays in storage after a restart, unused, as dropping a column rewrites the table', async () => {
  const { name } = await online(1);
  // TestSpace retires note.color.
  await sql(name, 'ALTER TABLE note ADD COLUMN color TEXT');
  await restart(name);
  expect((await sql(name, "SELECT name FROM pragma_table_info('note')")).map((column) => column.name)).toEqual(['id', 'text', 'color']);
});

test('table names ignore case in Durable Object SQLite: another case is refused, and a retired name in another case drops the table under its stored name', async () => {
  const { name } = await online(1);
  await runInDurableObject(object(name), (_: TestSpace, state) => {
    const query = (text: string, ...bindings: unknown[]) => state.storage.sql.exec(text, ...bindings).toArray();
    query('CREATE TABLE Memo (id TEXT PRIMARY KEY) WITHOUT ROWID');
    const storage = state.storage as unknown as Storage;
    expect(() => defineTables(storage, [sqliteTable('memo', { id: text().primaryKey() })])).toThrow('memo is stored as Memo');
    state.storage.transactionSync(() => evolve(query, [], ['memo'], false, () => 0));
    expect(nextDrop(query, [])?.name).toBe('Memo');
  });
});

// Durable Object SQLite permits only some PRAGMAs: reading a key's collation must pass them.
test('a synced key comparing other than byte for byte is refused in Durable Object SQLite, and one comparing byte for byte is not', async () => {
  const { name } = await online(1);
  await runInDurableObject(object(name), (_: TestSpace, state) => {
    state.storage.sql.exec('CREATE TABLE cased (id TEXT COLLATE NOCASE PRIMARY KEY) WITHOUT ROWID');
    state.storage.sql.exec('CREATE TABLE plain (id TEXT PRIMARY KEY) WITHOUT ROWID');
    state.storage.sql.exec('CREATE TABLE column (id TEXT COLLATE NOCASE, PRIMARY KEY (id COLLATE BINARY)) WITHOUT ROWID');
    const storage = state.storage as unknown as Storage;
    expect(() => defineTables(storage, [sqliteTable('cased', { id: text().primaryKey() })])).toThrow(
      'Key column cased.id of a synced table compares by NOCASE',
    );
    expect(() => defineTables(storage, [sqliteTable('column', { id: text().primaryKey() })])).toThrow(
      'Key column column.id of a synced table is declared with a COLLATE other than BINARY',
    );
    defineTables(storage, [sqliteTable('plain', { id: text().primaryKey() })]);
  });
});

// Durable Object SQLite permits only some PRAGMAs: reading which columns are generated must pass them.
test('a declared column the existing table holds as a generated one is refused in Durable Object SQLite, and an undeclared one is not', async () => {
  const { name } = await online(1);
  await runInDurableObject(object(name), (_: TestSpace, state) => {
    state.storage.sql.exec('CREATE TABLE memo (id TEXT PRIMARY KEY, label TEXT AS (upper(id)) STORED) WITHOUT ROWID');
    state.storage.sql.exec('CREATE TABLE plain (id TEXT PRIMARY KEY, label TEXT, initial TEXT AS (substr(label, 1, 1))) WITHOUT ROWID');
    const storage = state.storage as unknown as Storage;
    const declared = (table: string) => sqliteTable(table, { id: text().primaryKey(), label: text() });
    expect(() => defineTables(storage, [declared('memo')])).toThrow('Column memo.label is a generated column in the existing table');
    defineTables(storage, [declared('plain')]);
  });
});

type Make = (options?: Partial<ConstructorParameters<typeof Upkeep>[5]>, indexes?: string[]) => Upkeep;
type Query = (text: string, ...bindings: unknown[]) => Record<string, unknown>[];

/** Test helper running Upkeep scenarios in an isolated Durable Object, recording the events every Upkeep it makes reports. */
async function withUpkeep(run: (make: Make, timetable: Schedule, query: Query, events: SynclineEvent[]) => Promise<void>) {
  const { name } = await online(1);
  await runInDurableObject(object(name), async (_: TestSpace, state) => {
    const timetable = new Schedule(state.storage);
    const query: Query = (text, ...bindings) => state.storage.sql.exec(text, ...bindings).toArray();
    const events: SynclineEvent[] = [];
    // A commit log never over its limit, unless a test gives its own.
    const idle = { commitsOverLimit: () => false, truncate: () => false };
    const make: Make = (options, indexes = []) =>
      new Upkeep(query, indexes, [], timetable, (event) => events.push(event), { truncation: idle, ...options });
    await run(make, timetable, query, events);
  });
}

test('schedules commit log truncation on open and after commits when over limit, stepping until complete', async () => {
  await withUpkeep(async (make, timetable) => {
    const steps = [true, false];
    let full = true;
    const upkeep = make({ truncation: { commitsOverLimit: () => full, truncate: () => steps.shift() ?? false } });
    expect(timetable.when('syncline:truncate')).toBeDefined();
    const chore = upkeep.chore('syncline:truncate');
    expect(await chore?.run()).toBe(true);
    expect(await chore?.run()).toBe(false);
    timetable.cancel('syncline:truncate');
    full = false;
    upkeep.written();
    expect(timetable.when('syncline:truncate')).toBeUndefined();
    full = true;
    upkeep.written();
    expect(timetable.when('syncline:truncate')).toBeDefined();
  });
});

test('a private space whose commit log passes its byte cap truncates it by alarm after the next write, without a restart', async () => {
  const name = space();
  // Seeds 70 commits with ~1 MB primary keys each, exceeding the 64 MiB floor.
  const keys = `'[["note",{"id":"' || hex(randomblob(500000)) || '"}]]'`;
  await runInDurableObject(object(name), (_: TestSpace, state) => fillCommits(state.storage, 70, keys));
  await object(name).importNotes([{ id: 'n1', text: 'a write' }]);
  await vi.waitFor(async () => expect(await sql(name, 'SELECT 1 FROM _syncline_commit WHERE version = 0')).toEqual([]), {
    timeout: 10_000,
  });
});

test('truncating the history to the latest write after an import keeps only that commit, without keys: a device at it goes on incrementally, an earlier one downloads in full', async () => {
  const name = space();
  const { cookie: before } = await pull(name, null);
  await object(name).importNotes([{ id: 'n1', text: 'a' }]);
  await object(name).importNotes([{ id: 'n2', text: 'b' }], false, 'insert', [{ toLatest: true }]);
  expect(await sql(name, 'SELECT version, keys FROM _syncline_commit')).toEqual([{ version: 2, keys: '[]' }]);
  const { cookie: latest } = await pull(name, null);
  expect(await pull(name, latest)).toMatchObject({ base: latest, cookie: latest, patch: [] });
  expect((await pull(name, before)).patch[0]).toEqual({ op: 'clear' });
});

/** Creates a space holding one imported note, returning its name, a reader of its commit log, and the log it holds. */
async function imported() {
  const name = space();
  await object(name).importNotes([{ id: 'n1', text: 'a' }]);
  const commits = () => sql(name, 'SELECT version, keys FROM _syncline_commit ORDER BY version');
  return { name, commits, written: await commits() };
}

test('truncate refuses to run inside a write, which would delete or empty the segments the write already recorded, and the write rolls back', async () => {
  const { name, commits, written } = await imported();
  // Rows of 400-character keys: 2,600 of them pass the 1 MB of keys after which a write records a segment, 5,100 pass it twice. The
  // first row is one validation refuses, which a segment emptied before the write ends would let through.
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: String(index).padStart(400, '0'), text: index === 0 ? 'forbidden' : 'x' }));
  await runInDurableObject(object(name), (instance: TestSpace) => {
    // Integrator methods are protected; the cast reaches them as a subclass method would.
    const { mutate, truncate } = instance as unknown as {
      mutate: (write: (tx: Transaction) => void) => void;
      truncate: (options?: { toLatest?: boolean }) => void;
    };
    for (const [count, options] of [
      [1, undefined],
      [2600, { toLatest: true }],
      [5100, { toLatest: true }],
    ] as const)
      expect(() =>
        mutate((tx) => {
          for (const row of rows(count)) tx.insert(note, row);
          truncate(options);
        }),
      ).toThrow('truncate cannot run inside a write');
  });
  expect(await commits()).toEqual(written);
  expect(await sql(name, 'SELECT count(*) AS count FROM note')).toEqual([{ count: 1 }]);
});

test('truncate takes no options or { toLatest?: boolean } as a plain object, refusing anything else, a misspelled name included, before deleting history', async () => {
  const { name, commits, written } = await imported();
  expect(written).toHaveLength(2);
  const values = [
    null,
    0,
    -0.5,
    Number.NaN,
    Number.NEGATIVE_INFINITY,
    '',
    'a\0b',
    '\ud800',
    true,
    1n,
    Symbol('toLatest'),
    () => true,
    [],
    [true],
  ];
  const kinds = [
    ...values,
    ...values.filter((value) => typeof value !== 'boolean').map((toLatest) => ({ toLatest })),
    { tolatest: true },
    { toLatest: true, all: true },
    { toLatest: true, [Symbol('all')]: true },
    Object.create({ toLatest: true }),
    {
      get toLatest() {
        return true;
      },
    },
    new (class {
      get toLatest() {
        return true;
      }
    })(),
    new Boolean(true),
    new Map([['toLatest', true]]),
  ];
  await runInDurableObject(object(name), (instance: TestSpace) => {
    for (const options of kinds) expect(() => instance.importNotes([], false, 'insert', [options]), String(options)).toThrow(TypeError);
  });
  expect(await commits()).toEqual(written);
  // Far below the cap, the usual truncation leaves the history as it is.
  for (const options of [[], [undefined], [{}], [{ toLatest: undefined }], [{ toLatest: false }], [Object.create(null)]]) {
    await runInDurableObject(object(name), (instance: TestSpace) => instance.importNotes([], false, 'insert', options));
    expect(await commits()).toEqual(written);
  }
});

test('schedules bucket row counting on open when work is pending, stepping until finished', async () => {
  await withUpkeep(async (make, timetable) => {
    const steps = [true, false];
    const counting = { pending: () => true, step: () => steps.shift() ?? false };
    const chore = make({ counting }).chore('syncline:count');
    expect(timetable.when('syncline:count')).toBeDefined();
    expect(await chore?.run()).toBe(true);
    expect(await chore?.run()).toBe(false);
    timetable.cancel('syncline:count');
    make({ counting: { ...counting, pending: () => false } });
    expect(timetable.when('syncline:count')).toBeUndefined();
  });
});

test('builds pending indexes one per step, and reports a failing step to events with the step that failed', async () => {
  await withUpkeep(async (make, _, query, events) => {
    const chore = make(undefined, ['CREATE INDEX first ON note (text)', 'CREATE INDEX second ON note (id, text)']).chore('syncline:upkeep');
    const built = () => query("SELECT name FROM sqlite_schema WHERE name IN ('first', 'second') ORDER BY name").map((row) => row.name);
    expect(await chore?.run()).toBe(true);
    expect(built()).toEqual(['first']);
    expect(await chore?.run()).toBe(false);
    expect(built()).toEqual(['first', 'second']);
    const truncate = () => {
      throw new Error('disk full');
    };
    const broken = make({ truncation: { commitsOverLimit: () => false, truncate } }, ['CREATE INDEX third ON missing (id)']);
    // The schedule hands a rejected run to failed.
    const fail = async (chore: ReturnType<Upkeep['chore']>) =>
      chore?.failed(
        await Promise.resolve()
          .then(() => chore.run())
          .catch((error: unknown) => error),
      );
    await fail(broken.chore('syncline:upkeep'));
    await fail(broken.chore('syncline:truncate'));
    // With no index left to build, the step is dropping retired tables.
    make().chore('syncline:upkeep')?.failed(new Error('database locked'));
    expect(events).toEqual([
      { type: 'upkeep.failed', step: 'index', reason: expect.stringMatching(/^no such table: main\.missing/) },
      { type: 'upkeep.failed', step: 'truncate', reason: 'disk full' },
      { type: 'upkeep.failed', step: 'drop', reason: 'database locked' },
    ]);
  });
});
