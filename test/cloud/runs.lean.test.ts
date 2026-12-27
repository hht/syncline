import { integer, sqliteTable } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { beforeAll, expect, test } from 'vitest';
import { runAt } from '../../src/cloud/runs.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Change } from '../../src/protocol/messages.ts';
import type { Pushed } from '../../src/protocol/parse.ts';
import { lean } from '../support/test-lean.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Holds how pushed writes join into one to its Lean definition (proofs/Spec/Runs.lean), whose theorems say that a run leaves the same rows
// as its writes one by one, and writes every row that ends other than it was. Keys number the rows of two tables, which share their ids.

type Given = { put: boolean; key: number; row: [number, number][] };
/** A write, its changes null if it cannot join. */
type Write = { client: number; id: number; changes: Given[] | null };
/** Rows are keys with the values of all columns, 0 being null. */
type Script = { room: number; writes: Write[]; rows: [number, number[]][] };
type Run = { length: number; changes: Given[] };
type Expected = Run & { wrote: number[]; after: [number, number[]][] };

const name = (column: number) => `c${column}`;
const named = (row: [number, number][]) => Object.fromEntries(row.map(([column, value]) => [name(column), value || null]));
const tableOf = (key: number) => `t${key % 2}`;
const keyOf = (table: string, id: unknown) => Number(id) * 2 + Number(table.slice(1));
const changeOf = ({ put, key, row }: Given) => ({
  op: put ? ('put' as const) : ('patch' as const),
  table: tableOf(key),
  row: { id: Math.floor(key / 2), ...named(row) },
});
/** Columns in order: a row is the same whatever order they were given in. */
const sorted = (row: [number, number][]) => [...row].sort(([a], [b]) => a - b);

/** The run of the real writes, as the definition gives it. */
function real({ room, writes }: Script): Run | null {
  const mutations = writes.map(({ client, id }): Pushed => ({ client: String(client), id, changes: [] }));
  const run = runAt(mutations, 0, room, (write) => {
    const given = writes[mutations.indexOf(write)]?.changes;
    if (!given) return undefined;
    const keyed = given.map((one) => ({ change: changeOf(one), key: { id: changeOf(one).row.id } }));
    return { keyed, dropped: write.id % 2 === 0 ? [`dropped ${write.id}`] : undefined };
  });
  if (!run) return null;
  const joined = writes.slice(0, run.length).map(({ id }) => id);
  expect(run.last).toBe(joined.at(-1));
  expect(run.dropped).toEqual(joined.filter((id) => id % 2 === 0).map((id) => ({ id, names: [`dropped ${id}`] })));
  const changes = run.changes.map((change) => {
    if (change.op === 'del') throw new Error('a run deletes nothing');
    const { id, ...row } = change.row;
    const values = Object.entries(row).map(([column, value]): [number, number] => [Number(column.slice(1)), Number(value)]);
    return { put: change.op === 'put', key: keyOf(change.table, id), row: sorted(values) };
  });
  return { length: run.length, changes };
}

const values = fc.uniqueArray(fc.tuple(fc.nat(3), fc.nat(4)), { selector: ([column]) => column, maxLength: 4 });
const change = fc.record({ put: fc.boolean(), key: fc.nat(4), row: values });
const write = fc.record({
  client: fc.constantFrom(1, 1, 1, 1, 1, 1, 1, 2),
  gap: fc.constantFrom(0, 0, 0, 0, 0, 0, 0, 1),
  changes: fc.option(fc.uniqueArray(change, { selector: ({ key }) => key, maxLength: 3 }), { nil: null, freq: 12 }),
});
const script = fc.record({
  room: fc.constantFrom(1, 2, 3, 100),
  from: fc.nat(5),
  writes: fc.array(write, { minLength: 1, maxLength: 8 }),
  rows: fc.uniqueArray(fc.tuple(fc.nat(4), fc.array(fc.nat(4), { minLength: 4, maxLength: 4 })), { selector: ([key]) => key }),
});
const scripts = fc.sample(script, { numRuns: 20_000, seed: 1 }).map(({ from, writes, ...rest }): Script => {
  const gaps = (upTo: number) => writes.slice(0, upTo).reduce((sum, { gap }) => sum + gap, 0);
  return { ...rest, writes: writes.map(({ client, changes }, index) => ({ client, id: 1 + from + index + gaps(index + 1), changes })) };
});
let answers: (Expected | null)[] = [];
beforeAll(() => {
  answers = lean('run', scripts) as (Expected | null)[];
});

test('a run joins the writes, and gives the rows, that the Lean definition says', () => {
  const expected = answers.map(
    (run) => run && { length: run.length, changes: run.changes.map((one) => ({ ...one, row: sorted(one.row) })) },
  );
  expect(scripts.map(real)).toEqual(expected);
  // Runs of every length, and none, are among them
  const lengths = new Set(expected.map((run) => run?.length ?? 0));
  expect([...lengths].sort()).toEqual([0, 2, 3, 4, 5, 6, 7, 8]);
});

const columns = { c0: integer(), c1: integer(), c2: integer(), c3: integer() };
const tables = ['t0', 't1'].map((table) => sqliteTable(table, { id: integer().primaryKey(), ...columns }));

/** What a space holding the rows of a script names in the commit of its run, and the rows it then holds. */
function pushed({ writes, rows }: Script, length: number) {
  const storage = cloudStorage(...['t0', 't1'].map((table) => `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, c0, c1, c2, c3)`));
  const space = new Space(storage, tables);
  space.mutate((tx) => {
    for (const [key, values] of rows) {
      const { row } = changeOf({ put: true, key, row: values.map((value, column) => [column, value]) });
      tx.insert(tables[key % 2] as (typeof tables)[0], row);
    }
  });
  const before = space.head().version;
  space.push(
    writes
      .slice(0, length)
      .map(({ id, changes }) => ({ client: 'a', id, first: true, changes: (changes ?? []).map(changeOf) as Change[] })),
  );
  expect(space.head().version).toBe(before + 1);
  const [commit] = storage.sql.exec('SELECT keys FROM _syncline_commit ORDER BY version DESC LIMIT 1').toArray();
  const named = (JSON.parse(String(commit?.keys)) as [string, { id: number }][]).map(([table, { id }]) => keyOf(table, id));
  const after = ['t0', 't1'].flatMap((table) =>
    storage.sql
      .exec(`SELECT * FROM ${table}`)
      .toArray()
      .map(({ id, ...row }): [number, number[]] => [keyOf(table, id), Object.values(row).map(Number)]),
  );
  return { wrote: named.sort(), after: after.sort(([a], [b]) => a - b) };
}

test('the commit of a run names the rows, and leaves them as, the Lean definition says', () => {
  const runs = scripts.flatMap((script, index) => {
    const run = answers[index];
    return run && script.room === 100 ? [{ script, run }] : [];
  });
  expect(runs.length).toBeGreaterThan(1000);
  for (const { script, run } of runs.slice(0, 1000)) {
    const { wrote, after } = run;
    expect({ script, ...pushed(script, run.length) }).toEqual({ script, wrote: wrote.sort(), after });
  }
});
