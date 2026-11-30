import { env } from 'cloudflare:workers';
import { primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';
import type { BucketRules } from '../../src/cloud/rules.ts';
import { Space } from '../../src/cloud/space.ts';
import type { CloudStorage, Cursor } from '../../src/sqlite/storage.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { expectBounded, fillRows, measured, scale } from '../worker/test-reads.ts';

// Shared space scaling in real Durable Objects: chunk rowsRead does not grow with table size (even with selective filters) or with the
// writes since a chunk boundary, writes succeed with many rules.

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });

/** Runs body in a fresh object with project table created; uses private test object to avoid shared broadcast shard startup round in flight. */
const inObject = <T>(body: Parameters<typeof measured<T>>[1]) =>
  measured(env.SPACE.getByName(crypto.randomUUID()), (context) => {
    context.raw.sql.exec('CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
    return body(context);
  });

test('selective bucket filter (only final row matches): chunk rowsRead has upper bound independent of table size using index scan', () =>
  inObject(({ raw, storage, reads }) => {
    const buckets = { sparse: { project: { where: "status = 'sparse'" } } } satisfies BucketRules;
    // Table exists: rule indexes created in background; duplicated here for test setup.
    const rules = new Buckets([project], buckets);
    for (const sql of defineTables(storage, [project], [project], (table) => rules.indexes(table))) storage.sql.exec(sql);
    const space = new Space(storage, [project], { shared: { buckets, chunkRows: 100 } });
    fillRows(raw, 'project', scale, `printf('p%06d', i), CASE WHEN i = ${scale} THEN 'sparse' ELSE 'draft' END`);
    const subscribed = { subscription: ['["sparse"]'], sub: 'sparse' };
    const given: unknown[] = [];
    // Follows next to final chunk: each request is bounded.
    for (let cursor: string | undefined, step = 0; step < 10; step += 1) {
      reads.reset();
      const chunk = space.pullShared({ cookie: null, ...(cursor === undefined ? {} : { cursor }) }, subscribed);
      expectBounded(reads.total, `table has ${scale} rows, request ${step + 1}`);
      if ('reset' in chunk) throw new Error('unexpected reset');
      given.push(...chunk.patch.flatMap((op) => (op.op === 'put' ? [op.key.id] : [])));
      if ('cookie' in chunk) break;
      cursor = chunk.next;
    }
    expect(given).toEqual([`p${String(scale).padStart(6, '0')}`]);
  }));

test('first chunk of a full pull subscribed to 150 buckets over 20 tables: the lookups totalling its rows count toward the rowsRead bound', () =>
  measured(env.SPACE.getByName(crypto.randomUUID()), ({ raw, storage, reads }) => {
    const names = Array.from({ length: 20 }, (_, index) => `t${String(index).padStart(2, '0')}`);
    const tables = names.map((name) => sqliteTable(name, { id: text().primaryKey(), team: text() }));
    for (const name of names) raw.sql.exec(`CREATE TABLE ${name} (id TEXT PRIMARY KEY, team TEXT)`);
    const buckets = { team: Object.fromEntries(names.map((name) => [name, { by: ['team'] }])) } satisfies BucketRules;
    // A chunk boundary at every write: the full pull starts at the write below, after the tables entered sync.
    const space = new Space(storage, tables, { shared: { buckets, chunkRows: 1 } });
    fillRows(raw, 't00', scale, "'r' || i, 'b000'");
    space.mutate((tx) => tx.insert(tables[19] as (typeof tables)[number], { id: 'last', team: 'b149' }), 0);
    while (space.bucketRows?.step());
    // One lookup per table and bucket: 3,000, more than the headroom the bound leaves over the chunk's row budget.
    const subscription = Array.from({ length: 150 }, (_, index) => JSON.stringify(['team', `b${String(index).padStart(3, '0')}`]));
    reads.reset();
    const chunk = space.pullShared({ cookie: null }, { subscription, sub: 'many' });
    expect(chunk).toMatchObject({ next: expect.any(String), progress: { total: scale + 1 } });
    expectBounded(reads.total, `${scale} rows in one bucket, 3,000 lookups for the total`);
  }));

const member = sqliteTable('member', { org_id: text().notNull(), team_id: text().notNull(), id: text().notNull() }, (table) => [
  primaryKey({ columns: [table.org_id, table.team_id, table.id] }),
]);

/** A shared space bucketing the member table by `buckets`, with the table and its indexes created. */
function memberSpace(storage: CloudStorage, buckets: BucketRules) {
  storage.sql.exec(
    'CREATE TABLE member (org_id TEXT NOT NULL, team_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (org_id, team_id, id)) STRICT, WITHOUT ROWID',
  );
  const rules = new Buckets([member], buckets);
  for (const sql of defineTables(storage, [member], [member], (table) => rules.indexes(table))) storage.sql.exec(sql);
  return new Space(storage, [member], { shared: { buckets } });
}

/** Bucket rules whose column leads the member table's primary key. */
const byOrg = { org: { member: { by: ['org_id'] } } } satisfies BucketRules;

/** Bucket rules whose column follows one that every row of a bucket holds at one value: each team belongs to one org. */
const byTeam = { team: { member: { by: ['team_id'] } } } satisfies BucketRules;

/** Bucket rules whose columns are the leading primary key columns in another order, which the primary key serves as well. */
const byTeamInOrg = { pair: { member: { by: ['team_id', 'org_id'] } } } satisfies BucketRules;

/** Rows each statement matching `statement` writes during `write`: the index rows it rewrites are billed with it. */
function rowsWritten(storage: CloudStorage, statement: RegExp, write: () => void) {
  const exec = storage.sql.exec;
  const writes: Cursor[] = [];
  storage.sql.exec = (sql, ...bindings) => {
    const cursor = exec(sql, ...bindings);
    if (statement.test(sql)) writes.push(cursor);
    return cursor;
  };
  write();
  return writes.map((cursor) => cursor.rowsWritten);
}

test.for([
  { place: 'leading', buckets: byOrg, bucket: '["org","o1"]' },
  { place: 'after a column the bucket holds at one value in', buckets: byTeam, bucket: '["team","t1"]' },
  { place: 'and the one before it, in the other order,', buckets: byTeamInOrg, bucket: '["pair","t1","o1"]' },
])('bucket column $place a composite primary key: chunk rowsRead stays bounded deep into the bucket', ({ buckets, bucket }) =>
  measured(env.SPACE.getByName(crypto.randomUUID()), ({ raw, storage, reads }) => {
    const space = memberSpace(storage, buckets);
    fillRows(raw, 'member', scale, "'o1', 't1', printf('m%06d', i)");
    const subscribed = { subscription: [bucket], sub: 'o1' };
    // Later chunks start deeper into the bucket: each must read about one chunk of rows, not every row before it.
    for (let cursor: string | undefined, step = 0; step < 3; step += 1) {
      reads.reset();
      const chunk = space.pullShared({ cookie: null, ...(cursor === undefined ? {} : { cursor }) }, subscribed);
      expectBounded(reads.total, `bucket has ${scale} rows, request ${step + 1}`);
      if (!('next' in chunk) || 'cookie' in chunk) throw new Error('expected a chunk with more to follow');
      cursor = chunk.next;
    }
  }),
);

test.for([byOrg, byTeamInOrg])(
  'an insert into a table whose bucket columns lead its primary key, in any order, writes one row (no bucket index)',
  (buckets) =>
    measured(env.SPACE.getByName(crypto.randomUUID()), ({ storage }) => {
      const space = memberSpace(storage, buckets);
      const insert = () => space.mutate((tx) => tx.insert(member, { org_id: 'o1', team_id: 't1', id: 'm1' }), 0);
      expect(rowsWritten(storage, /^insert into "member"/, insert)).toEqual([1]);
    }),
);

/** count rules where rule i matches rows where status equals rule name. */
const rules = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`v${i}`, { project: { where: `status = 'v${i}'` } }]));

test('table participating in 300 bucket rules accepts backend writes without exceeding statement argument limits', () =>
  inObject(({ storage }) => {
    const space = new Space(storage, [project], { shared: { buckets: rules(300), chunkRows: 100 } });
    expect(() => space.mutate((tx) => tx.upsert(project, { id: 'a', status: 'v0' }), 0)).not.toThrow();
  }));

test('single row matching 300 rules: round payload sizes by touched rows capped at limit without replicating per rule', () =>
  inObject(({ storage }) => {
    const everywhere = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`v${i}`, { project: {} }]));
    const space = new Space(storage, [project], { shared: { buckets: everywhere } });
    const base = space.head();
    space.mutate((tx) => tx.upsert(project, { id: 'a', status: 'v0' }), 0);
    const round = space.round(64_000, base);
    expect(round.rows).toHaveLength(1);
    expect(round.rows?.[0]?.now).toHaveLength(300);
    expect(JSON.stringify(round.rows).length).toBeLessThanOrEqual(64_000);
    expect(space.round(1000, base).rows).toBeUndefined();
  }));

const task = sqliteTable('task', { id: text().primaryKey(), team: text(), title: text() });

test('a server write reads as many rows 900 writes after a chunk boundary as the second write after it', () =>
  measured(env.SPACE.getByName(crypto.randomUUID()), ({ raw, storage, reads }) => {
    raw.sql.exec('CREATE TABLE task (id TEXT PRIMARY KEY, team TEXT, title TEXT)');
    const space = new Space(storage, [task], { shared: { buckets: { all: { task: {} } } } });
    const write = (index: number) => {
      reads.reset();
      space.mutate((tx) => tx.insert(task, { id: `t${index}` }), 0);
      return reads.total;
    };
    write(0);
    const second = write(1);
    for (let index = 2; index < 900; index += 1) write(index);
    expect(write(900)).toBe(second);
  }));

test.for(['update', 'upsert'] as const)(
  'a server %s changing only an unindexed column writes one row (the bucket index is left alone)',
  (write) =>
    measured(env.SPACE.getByName(crypto.randomUUID()), ({ storage }) => {
      const buckets = { team: { task: { by: ['team'] } } } satisfies BucketRules;
      const rules = new Buckets([task], buckets);
      storage.sql.exec('CREATE TABLE task (id TEXT PRIMARY KEY, team TEXT, title TEXT) STRICT, WITHOUT ROWID');
      for (const sql of defineTables(storage, [task], [task], (table) => rules.indexes(table))) storage.sql.exec(sql);
      const space = new Space(storage, [task], { shared: { buckets } });
      space.mutate((tx) => tx.insert(task, { id: 'a', team: 'red', title: 'old' }), 0);
      const change = () => space.mutate((tx) => tx[write](task, { id: 'a', title: 'new' }), 0);
      expect(rowsWritten(storage, /^(update|insert into) "task"/, change)).toEqual([1]);
    }),
);
