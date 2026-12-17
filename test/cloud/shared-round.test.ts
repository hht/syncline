import { expect, test } from 'vitest';
import { readRows } from '../../src/cloud/limits.ts';
import { cabinet, doc, project } from '../support/test-cabinet.ts';

// Shard broadcast rounds that carry no rows past their limits, so shards push hints and devices pull over HTTP instead, and rounds
// exactly at those limits, which still carry them.

test('shard broadcast round carries no rows from a base off history, such as a cookie confirmed before a restore', () => {
  const { space, publish } = cabinet();
  publish('p1');
  const head = space.head();
  const forked = { version: head.version, nonce: head.nonce + 1 };
  expect(space.round(64_000, forked)).toEqual({ base: forked, cookie: head, incarnation: expect.any(Number) });
});

test('shard broadcast round carries no rows once reading the commits since base would exceed readRows, and carries them reading exactly readRows', () => {
  const { cloud, space, publish } = cabinet();
  const base = space.head();
  publish('q0');
  const within = space.head();
  // Each commit costs one statement row, so readRows commits after within, each repeating the keys of q0's commit, read exactly
  // readRows, and the one more after base exceeds the budget.
  cloud.sql.exec(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO _syncline_commit (version, nonce, keys, bytes) SELECT q.version + i, i, q.keys, q.bytes + i * octet_length(q.keys)
     FROM n, (SELECT version, keys, bytes FROM _syncline_commit WHERE version = ?) AS q`,
    readRows,
    within.version,
  );
  expect(space.round(Number.POSITIVE_INFINITY, base).rows).toBeUndefined();
  // q0 published a project and its doc.
  expect(space.round(Number.POSITIVE_INFINITY, within).rows).toHaveLength(2);
  expect(space.round(Number.POSITIVE_INFINITY, space.head()).rows).toEqual([]);
});

test('shard broadcast round carries rows while the commit keys written since base fit in limit, not counting keys written before base', () => {
  const { cloud, space, publish } = cabinet();
  publish('p1', 'draft');
  const base = space.head();
  // Commits rewriting one row hold more key bytes than the one row of the round.
  for (const status of ['a', 'b', 'c', 'd', 'e']) space.mutate((tx) => tx.update(project, { id: 'p1', status }));
  const [written] = cloud.sql
    .exec('SELECT sum(length(CAST(keys AS BLOB))) AS bytes FROM _syncline_commit WHERE version > ?', base.version)
    .toArray();
  const bytes = Number(written?.bytes);
  expect(space.round(bytes, base).rows).toEqual([
    { table: 'project', key: { id: 'p1' }, row: { id: 'p1', status: 'e' }, now: ['["all"]'], touched: ['["all"]'] },
  ]);
  expect(space.round(bytes - 1, base)).not.toHaveProperty('rows');
});

test('shard broadcast round carries rows whose JSON fits in limit exactly', () => {
  const { space } = cabinet();
  const base = space.head();
  space.mutate((tx) => {
    tx.insert(project, { id: 'p1', status: 'draft' });
    tx.insert(doc, { id: 'p1-d', project_id: 'p1', exposure: 'admin' });
  });
  const rows = [
    { table: 'project', key: { id: 'p1' }, row: { id: 'p1', status: 'draft' }, now: ['["all"]'], touched: ['["all"]'] },
    { table: 'doc', key: { id: 'p1-d' }, row: { id: 'p1-d', project_id: 'p1', exposure: 'admin' }, now: ['["all"]'], touched: ['["all"]'] },
  ];
  const chars = rows.reduce((sum, row) => sum + JSON.stringify(row).length, 0);
  expect(space.round(chars, base).rows).toEqual(rows);
  expect(space.round(chars - 1, base)).not.toHaveProperty('rows');
});
