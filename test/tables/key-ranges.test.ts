import { expect, test } from 'vitest';
import { quote } from '../../src/sqlite/sql.ts';
import { inRange, type Key } from '../../src/tables/keys.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Key ranges within a lane that fixes key columns (a bucket's equality columns): narrowing a bound to the other columns must select
// exactly the rows the whole-key comparison selects, whatever the bound holds in the fixed columns and wherever they sit in the key.

const key = ['org', 'team', 'id'];
const storage = cloudStorage('CREATE TABLE member (org TEXT, team INTEGER, id TEXT, PRIMARY KEY (org, team, id))');
for (const org of ['a', 'b', 'c'])
  for (const team of [1, 2, 10]) for (const id of ['x', 'y']) storage.sql.exec('INSERT INTO member VALUES (?, ?, ?)', org, team, id);

const ids = (where: string, bindings: unknown[]) =>
  storage.sql
    .exec(`SELECT org, team, id FROM member WHERE ${where} ORDER BY org, team, id`, ...bindings)
    .toArray()
    .map(({ org, team, id }) => `${org}${team}${id}`);

const bounds: (Key | undefined)[] = [
  undefined,
  ...['a', 'b', 'c'].flatMap((org) => [1, 2, 10].flatMap((team) => ['x', 'y', 'z'].map((id) => ({ org, team, id })))),
  { org: 'b', team: '2', id: 'x' },
];

test.for([
  { lane: { org: 'b' }, where: 'org = ?' },
  { lane: { org: 'b', team: 2 }, where: 'org = ? AND team = ?' },
  { lane: { org: 'b', team: 2, id: 'x' }, where: 'org = ? AND team = ? AND id = ?' },
  { lane: { team: 2 }, where: 'team = ?' },
  { lane: { org: 'b', id: 'x' }, where: 'org = ? AND id = ?' },
  { lane: { id: 'y' }, where: 'id = ?' },
])('a lane fixing $lane selects what the whole key selects, for every bound', ({ lane, where }) => {
  const fixed = new Map(Object.entries(lane));
  const columns = key.map(quote);
  for (const after of bounds)
    for (const until of bounds) {
      const narrowed = inRange(columns, { key, after, until, fixed });
      const whole = inRange(columns, { key, after, until });
      expect(ids(`${where} AND ${narrowed.where}`, [...fixed.values(), ...narrowed.bindings]), JSON.stringify({ after, until })).toEqual(
        ids(`${where} AND ${whole.where}`, [...fixed.values(), ...whole.bindings]),
      );
    }
});

test('a bound narrowed past the fixed columns lets SQLite search the key index from the bound, not scan the lane from its start', () => {
  const fixed = new Map<string, unknown>([['org', 'b']]);
  const narrowed = inRange(key.map(quote), { key, after: { org: 'b', team: 2, id: 'x' }, fixed });
  const plan = storage.sql
    .exec(`EXPLAIN QUERY PLAN SELECT id FROM member WHERE org = ? AND ${narrowed.where}`, 'b', ...narrowed.bindings)
    .toArray()
    .map(({ detail }) => detail);
  expect(plan).toEqual(['SEARCH member USING PRIMARY KEY (org=? AND (team,id)>(?,?))']);
});
