import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';
import { SynclineBroadcast, SynclineSharedSpace, SynclineSpace } from '../../src/cloudflare/index.ts';
import { eachHostile, expectTaken, isRecord, isRetired, namespaceOf, refusal } from '../support/test-hostile.ts';
import { object, space } from '../worker/test-space.ts';
import { note, type TestSpace } from '../worker/test-worker.ts';

// The options of private and shared spaces as their documentation states them: each value either takes effect or throws when the
// object starts, naming the option, whatever reaches the constructor (callers without type checking, unset environment variables).

const extra = sqliteTable('extra', { id: text().primaryKey() });

/**
 * Starts a private space with options in a fresh object, declaring a table it lacks, and returns undefined if it starts or the error
 * refusing them. A refused start commits no version: the next start would not see the table enter, and keep connections that must pull it.
 */
const spaceRefusal = (options: Record<string, unknown>) =>
  runInDurableObject(object(space()), async (_: TestSpace, state) => {
    const head = () => state.storage.sql.exec('SELECT max(version) AS version FROM _syncline_commit').one().version;
    const before = head();
    const refused = await refusal(() => new SynclineSpace(state, env, { note, extra }, options));
    if (refused !== undefined) expect(head()).toBe(before);
    return refused;
  });

const isNumber = (value: unknown): value is number => typeof value === 'number';
const positive = (value: unknown) => isNumber(value) && Number.isFinite(value) && value > 0;
const positiveInteger = (value: unknown) => isNumber(value) && Number.isInteger(value) && value > 0;
// Every hostile value that is a record is empty: none holds a table.
const noTables = (value: unknown) => isRecord(value) && Object.keys(value).length === 0;
const cloudNote = (value: unknown) => isRecord(value) && Object.values(value).length === 1 && Object.values(value)[0] === note;
const exporter = { position: async () => undefined, write: async () => undefined };

test.for([
  { option: 'cloud', legal: (value: unknown) => noTables(value) || cloudNote(value), edges: [{ note }, namespaceOf({ note }), note] },
  { option: 'readOnly', legal: (value: unknown) => Array.isArray(value) && value.length === 0, edges: [] },
  { option: 'retired', legal: isRetired, edges: [['gone', 'gone.note', 'note.color'], ['a', 1], ['a.b.c']] },
  { option: 'validation', legal: (value: unknown) => value instanceof Map, edges: [new Map()] },
  { option: 'onEvent', legal: (value: unknown) => typeof value === 'function', edges: [] },
  { option: 'writeQuota', legal: () => false, edges: [{ rate: 1 }, { burst: 1 }] },
  { option: 'dailyWrites', legal: positive, edges: [0.5, 1e9] },
  { option: 'connections', legal: positiveInteger, edges: [32] },
  {
    option: 'exporters',
    legal: (value: unknown) => isRecord(value) && Object.entries(value).every(([name, each]) => name.isWellFormed() && each === exporter),
    edges: [{ d1: exporter }, { d1: {} }, { d1: { position: exporter.position } }, { '\uD800': exporter }],
  },
  // The run time, from now, must fit an alarm (9,223,372,036,854 ms, in 2262).
  {
    option: 'exportDelay',
    legal: (value: unknown) => isNumber(value) && value >= 0 && Date.now() + value <= 9_223_372_036_854,
    edges: [60_000, 86_400_000, 1e13],
  },
  { option: 'exportBudget', legal: (value: unknown) => isNumber(value) && value > 0 && value <= 780_000, edges: [780_000, 780_001] },
] as const)(
  'SynclineSpace takes $option as documented and refuses any other value with an error naming it',
  async ({ option, legal, edges }) => {
    await eachHostile([...edges], async (value) =>
      expectTaken(await spaceRefusal({ [option]: value }), value === undefined || legal(value), new RegExp(option, 'i')),
    );
  },
);

test('SynclineSpace takes a schema of tables and refuses any other value with an error naming it', async () => {
  await eachHostile([{ note }, namespaceOf({ note }), note], async (schema) =>
    expectTaken(
      await runInDurableObject(object(space()), (_: TestSpace, state) => refusal(() => new SynclineSpace(state, env, schema as never))),
      isRecord(schema) && Object.values(schema).every((table) => table === note),
      /schema/,
    ),
  );
});

test.for(['rate', 'burst'])(
  'SynclineSpace takes writeQuota.%s that is a positive finite number and refuses any other value',
  async (field) => {
    await eachHostile([0.5, 1e9], async (value) =>
      expectTaken(await spaceRefusal({ writeQuota: { rate: 1, burst: 1, [field]: value } }), positive(value), `writeQuota.${field}`),
    );
  },
);

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });
const rules = { all: { project: {} } };
let shared = 0;

/** Starts a shared space with options in a fresh object, returning undefined if it starts or the error refusing them. */
const sharedRefusal = (options: Record<string, unknown>) =>
  runInDurableObject(object(`shared-options-${shared++}`), async (_: TestSpace, state) => {
    const broadcast = (bindings: Env) => bindings.CABINET_BROADCAST;
    const refused = await refusal(() => new SynclineSharedSpace(state, env, { schema: { project }, rules, broadcast, ...options }));
    // A space starts by delivering its first round to every shard; left to run, that outlasts the test.
    await state.storage.deleteAlarm();
    return refused;
  });

test.for([
  // Without the table its rules name, the rules refuse it.
  {
    option: 'schema',
    legal: (value: unknown) => isRecord(value) && Object.values(value).length === 1 && Object.values(value)[0] === project,
    edges: [{ project }, namespaceOf({ project }), project],
    names: /schema|not a synced table/,
  },
  { option: 'cloud', legal: noTables, edges: [] },
  { option: 'retired', legal: isRetired, edges: [['gone', 'gone.note']] },
  { option: 'validation', legal: (value: unknown) => value instanceof Map, edges: [new Map()] },
  { option: 'onEvent', legal: (value: unknown) => typeof value === 'function', edges: [] },
  { option: 'broadcast', legal: () => false, edges: [], names: 'broadcast must be a function returning a Durable Object namespace' },
  { option: 'shards', legal: (value: unknown) => positiveInteger(value) && (value as number) <= 10_000, edges: [16, 10_000, 10_001] },
  { option: 'chunkRows', legal: positiveInteger, edges: [1000] },
  // A space without rules gives devices no rows.
  { option: 'rules', legal: (value: unknown) => value === rules || noTables(value), edges: [rules], names: /rules|bucket rule/i },
] as const)('SynclineSharedSpace takes $option as documented and refuses any other value with an error naming it', async (entry) => {
  const { option, legal, edges } = entry;
  const required = ['schema', 'rules', 'broadcast'].includes(option);
  await eachHostile([...edges], async (value) =>
    expectTaken(
      await sharedRefusal({ [option]: value }),
      legal(value) || (value === undefined && !required),
      'names' in entry ? entry.names : new RegExp(option, 'i'),
    ),
  );
});

test.for([
  // A rule holds tables; every hostile record is empty.
  { place: 'a rule', rules: (value: unknown) => ({ all: value }), legal: () => false },
  // A table of a rule holds where and by, both optional.
  { place: 'a table of a rule', rules: (value: unknown) => ({ all: { project: value } }), legal: noTables },
  {
    place: 'by',
    rules: (value: unknown) => ({ all: { project: { by: value } } }),
    legal: (value: unknown) =>
      value === undefined || (Array.isArray(value) && value.every((column) => column === 'id' || column === 'status')),
  },
  // SQL filters: other hostile text is not SQL or names no column.
  {
    place: 'where',
    rules: (value: unknown) => ({ all: { project: { where: value } } }),
    legal: (value: unknown) => value === undefined || value === '1' || value === "status = 'published'",
  },
] as const)(
  'SynclineSharedSpace takes $place in bucket rules as documented and refuses any other value with an error naming the rule',
  async ({ rules: at, legal }) => {
    await eachHostile([[], ['id'], ['status', 'id'], ['nothing'], "status = 'published'"], async (value) =>
      expectTaken(await sharedRefusal({ rules: at(value) }), legal(value), /rule \\"all/),
    );
  },
);

/**
 * Runs `body` in a fresh object, given a function starting a shared space there with rules, returning undefined or its refusal, and one
 * starting it as is.
 */
const inSharedObject = (
  body: (
    start: (rules: unknown) => Promise<string | undefined>,
    storage: DurableObjectStorage,
    open: (rules: unknown) => unknown,
  ) => Promise<void>,
) =>
  runInDurableObject(object(`shared-options-${shared++}`), async (_: TestSpace, state) => {
    const broadcast = (bindings: Env) => bindings.CABINET_BROADCAST;
    const open = (rules: unknown) => new SynclineSharedSpace(state, env, { schema: { project }, rules, broadcast } as never);
    await body((rules) => refusal(() => open(rules)), state.storage, open);
    await state.storage.deleteAlarm();
  });

// The index of a filter added to a table holding rows is built in the background, where these failed at every retry, and the long
// pattern failed every write too; on an empty table the index came at start, failing every write. The check leaves nothing behind.
test.for([
  { where: "date('now') > '2000'", error: 'non-deterministic use of date() in an index' },
  { where: 'unixepoch() > 0', error: 'non-deterministic use of unixepoch() in an index' },
  { where: `status LIKE '${'a'.repeat(51)}'`, error: 'LIKE or GLOB pattern too complex' },
])('a deploy adding the filter $where refuses the start, whether its table holds rows or not', async ({ where, error }) => {
  await inSharedObject(async (start, storage, open) => {
    const tables = () => storage.sql.exec("SELECT name FROM sqlite_schema WHERE type IN ('table', 'index') ORDER BY name").toArray();
    const filtered = { all: { project: { where } } };
    expect(await start(filtered)).toMatch(`Bucket rule \\"all\\" filter on \\"project\\" fails in SQLite: Error: ${error}`);
    // The error SQLite threw stays reachable as the cause
    expect(() => open(filtered)).toThrow(
      expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringContaining(error) }) }),
    );
    expect(await start(rules)).toBeUndefined();
    storage.sql.exec("INSERT INTO project VALUES ('p1', 'a')");
    const before = tables();
    expect(await start(filtered)).toMatch(error);
    expect(tables()).toEqual(before);
  });
});

// Durable Object SQL reads a double-quoted word naming no column as text, until a column of that name is added under the same filter.
test('a filter holding text in double quotes refuses the start, and one naming its columns there starts', async () => {
  await inSharedObject(async (start, storage) => {
    expect(storage.sql.exec('SELECT "zz" AS v').one().v).toBe('zz');
    expect(await start({ all: { project: { where: 'status = "draft"' } } })).toMatch('\\"project\\" holds \\"draft\\" in double quotes');
    expect(await start({ all: { project: { where: `"status" = 'draft'` } } })).toBeUndefined();
  });
});

// Trying a filter writes rows, rolled back but likely billed, so a restart tries only filters whose index is not built yet: a built one
// passed, as the index carrying it was built after.
test('a start does not try the filter of a rule whose index is built', async () => {
  await inSharedObject(async (start, storage) => {
    const filtered = { all: { project: { where: "date('now') > '2000'" } } };
    expect(await start(rules)).toBeUndefined();
    const [index] = new Buckets([project], filtered).indexes('project');
    storage.sql.exec(`CREATE INDEX "${index?.name}" ON project (id)`);
    expect(await start(filtered)).toBeUndefined();
  });
});

// Each filter alone fits an index, built when the start creates the table: the refusal must come before it, which the start would leave.
test('rules failing in SQLite only once combined refuse the start before building any index', async () => {
  await inSharedObject(async (start, storage) => {
    const where = Array.from({ length: 97 }, (_, n) => `status = 's${n}'`).join(' OR ');
    expect(await start({ all: { project: { where } } })).toMatch('Bucket rules covering \\"project\\" fail in SQLite once combined');
    const built = storage.sql.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'project' AND sql IS NOT NULL");
    expect(built.toArray()).toEqual([]);
  });
});

test('a shared space name fits when its longest shard name does, a two-digit shard suffix included', async () => {
  const start = (name: string) =>
    runInDurableObject(object(name), async (_: TestSpace, state) => {
      const broadcast = (bindings: Env) => bindings.CABINET_BROADCAST;
      const refused = await refusal(() => new SynclineSharedSpace(state, env, { schema: { project }, rules, broadcast, shards: 10 }));
      await state.storage.deleteAlarm();
      return refused;
    });
  // The last of 10 shards is "#9": 1,022 characters and the suffix fill the 1,024 bytes
  expect(await start('t'.repeat(1022))).toBeUndefined();
  expect(await start('u'.repeat(1023))).toMatch('(#9) it must fit in 1024 bytes');
});

test('a broadcast shard refusing a round is reported to onEvent as notice.failed, and a write changing no row sends it nothing', async () => {
  const name = `shared-options-${shared++}`;
  await env.CABINET_BROADCAST.getByName(`${name}#0`).broken(true);
  await runInDurableObject(object(name), async (_: TestSpace, state) => {
    const events: unknown[] = [];
    const space = new (class extends SynclineSharedSpace<Env> {
      publish = () => this.mutate((tx) => tx.upsert(project, { id: 'p1', status: 'a' }));
      withdraw = () => this.mutate((tx) => tx.delete(project, { id: 'missing' }));
    })(state, env, {
      schema: { project },
      rules,
      broadcast: (bindings: Env) => bindings.CABINET_BROADCAST,
      onEvent: (event) => events.push(event),
    });
    await space.publish();
    const failed = { type: 'notice.failed', shard: `${name}#0`, reason: 'Error: Broadcast shard failed' };
    expect(events.filter((event) => (event as { type: string }).type === 'notice.failed')).toEqual([failed]);
    // The shard is still behind; the alarm retries it, not a write that commits nothing
    await space.withdraw();
    expect(events.filter((event) => (event as { type: string }).type === 'notice.failed')).toEqual([failed]);
    await state.storage.deleteAlarm();
  });
});

// The documented edge case: a filter failing only on some rows passes the start, which tries it on a row of nulls and leaves nothing
// behind, so the next start tries it again; the index build and the bucket count fail on the stored row, reported at every try.
test('a filter failing only on a stored row starts, and upkeep.failed reports the index build and count failing at each try', async () => {
  await runInDurableObject(object(`shared-options-${shared++}`), async (_: TestSpace, state) => {
    const failed = new Set<string>();
    const open = (where?: string) =>
      new SynclineSharedSpace(state, env, {
        schema: { project },
        rules: { all: { project: where === undefined ? {} : { where } } },
        broadcast: (bindings: Env) => bindings.CABINET_BROADCAST,
        onEvent: (event: { type: string; step?: string; reason?: string }) => {
          if (event.type === 'upkeep.failed') failed.add(`${event.step}: ${event.reason}`);
        },
      } as never);
    open();
    state.storage.sql.exec("INSERT INTO project VALUES ('p1', 'text')");
    open("json_extract(status, '$.a') = 1");
    const space = open("json_extract(status, '$.a') = 1");
    for (const _ of [1, 2, 3]) {
      await space.alarm();
      // Past the retry backoff, so the next alarm runs every chore again.
      state.storage.sql.exec('UPDATE _syncline_schedule SET at = at - 7200000');
    }
    expect([...failed].sort()).toEqual(['count: malformed JSON: SQLITE_ERROR', 'index: malformed JSON: SQLITE_ERROR']);
    await state.storage.deleteAlarm();
  });
});

test('SynclineBroadcast takes the shared space namespace and onEvent as documented, or throws naming them', async () => {
  let shard = 0;
  /** Starts a broadcast shard with arguments in a fresh object, returning undefined if it starts or the error refusing them. */
  const broadcastRefusal = (namespace: unknown, onEvent: unknown) =>
    runInDurableObject(env.CABINET_BROADCAST.getByName(`options-${shard++}#0`), (_, state) =>
      refusal(() => new SynclineBroadcast(state, env, namespace as never, onEvent as never)),
    );
  await eachHostile([env.CABINET], async (namespace) =>
    expectTaken(await broadcastRefusal(namespace, undefined), namespace === env.CABINET, 'namespace'),
  );
  await eachHostile([], async (onEvent) =>
    expectTaken(await broadcastRefusal(env.CABINET, onEvent), onEvent === undefined || typeof onEvent === 'function', 'onEvent'),
  );
});
