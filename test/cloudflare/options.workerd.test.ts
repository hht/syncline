import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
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
  { option: 'broadcast', legal: () => false, edges: [] },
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
