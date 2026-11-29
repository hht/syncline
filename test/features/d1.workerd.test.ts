import { env } from 'cloudflare:workers';
import { beforeAll, expect, test } from 'vitest';
import { d1Exporter } from '../../src/cloudflare/index.ts';
import type { Exporter } from '../../src/features/exports.ts';
import { eachHostile } from '../support/test-hostile.ts';

// The D1 exporter writing chunks into D1 in workerd: each operation of the patch, fenced by the claim its position() made.

type Patch = Parameters<Exporter['write']>[0]['patch'];

const db = env.EXPORTS;
const tables = { note: 'exported_note', pair: 'exported_pair' };
const exporterOf = (space: string, mapped: Record<string, string> = tables) =>
  d1Exporter(db, env.SPACE.idFromName(space), { tables: mapped });

beforeAll(() =>
  db.batch([
    // A plain table and a WITHOUT ROWID one, as the exports guide advises by row size.
    db.prepare('CREATE TABLE exported_note (space TEXT NOT NULL, id TEXT NOT NULL, text TEXT, PRIMARY KEY (space, id))'),
    db.prepare(
      'CREATE TABLE exported_pair (space TEXT NOT NULL, a TEXT NOT NULL, b INTEGER NOT NULL, PRIMARY KEY (space, a, b)) WITHOUT ROWID',
    ),
    db.prepare(
      'CREATE TABLE syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT) WITHOUT ROWID',
    ),
    db.prepare(
      'CREATE TABLE "exported ""wide""" (space TEXT NOT NULL, id TEXT NOT NULL, text TEXT, rank INTEGER, PRIMARY KEY (space, id))',
    ),
  ]),
);

const notes = async (space: string) =>
  (await db.prepare('SELECT id, text FROM exported_note WHERE space = ? ORDER BY id').bind(space).all()).results;
const pairs = async (space: string) =>
  (await db.prepare('SELECT a, b FROM exported_pair WHERE space = ? ORDER BY a, b').bind(space).all()).results;

const put = (id: string, text: string | null) => ({ op: 'put' as const, table: 'note', key: { id }, row: { id, text } });
const pair = (a: string, b: number) => ({ op: 'put' as const, table: 'pair', key: { a, b }, row: { a, b } });

/** Delivers patch as an export run does: asks for the position, then writes the chunk from it. */
async function send(exporter: Exporter, next: string, patch: Patch, reset = false) {
  const from = await exporter.position();
  await exporter.write({ from, next, reset, patch });
}

test('a chunk upserts its rows under the space, deletes its dels, and saves next as the position', async () => {
  const exporter = exporterOf('s1');
  expect(await exporter.position()).toBeUndefined();
  await send(exporter, 'p1', [{ op: 'clear' }, put('n1', 'one'), put('n2', 'two'), pair('x', 1), pair('x', 2)]);
  await send(exporter, 'p2', [put('n1', 'uno'), put('n3', null), { op: 'del', table: 'note', key: { id: 'n2' } }]);
  await send(exporter, 'p3', [{ op: 'del', table: 'pair', key: { a: 'x', b: 1 } }]);
  expect(await exporter.position()).toBe('p3');
  expect(await notes('s1')).toEqual([
    { id: 'n1', text: 'uno' },
    { id: 'n3', text: null },
  ]);
  expect(await pairs('s1')).toEqual([{ a: 'x', b: 2 }]);
});

// D1 bills each row written: a put of a row it already holds must leave it alone when no column besides the key could change.
test('putting again a row of a table of key columns only writes no row', async () => {
  const written: number[] = [];
  const counting = {
    prepare: (sql: string) => db.prepare(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await db.batch(statements);
      written.push(results[0]?.meta.rows_written ?? -1);
      return results;
    },
  };
  const exporter = d1Exporter(counting as never, env.SPACE.idFromName('s-keys'), { tables });
  await send(exporter, 'p1', [{ op: 'clear' }, pair('k', 1)]);
  await send(exporter, 'p2', [pair('k', 1)]);
  expect([written.at(-1), await pairs('s-keys')]).toEqual([0, [{ a: 'k', b: 1 }]]);
});

test('a chunk of a run another run has since claimed the space from throws and writes nothing, whatever its from', async () => {
  const exporter = exporterOf('s2');
  await send(exporter, 'p1', [put('a', 'a')]);
  // A run that timed out, or the object before a deploy, still has a chunk on its way.
  const late = exporterOf('s2');
  const lateFrom = await late.position();
  await send(exporter, 'p2', [put('b', 'b')]);
  await expect(late.write({ from: lateFrom, next: 'x', reset: false, patch: [{ op: 'clear' }] })).rejects.toThrow('claimed');
  await expect(late.write({ from: undefined, next: 'x', reset: false, patch: [{ op: 'clear' }] })).rejects.toThrow('claimed');
  expect(await exporter.position()).toBe('p2');
  expect(await notes('s2')).toEqual([
    { id: 'a', text: 'a' },
    { id: 'b', text: 'b' },
  ]);
});

test("clear deletes the space's rows in every table, a dropped table deletes them in its own, and other spaces keep theirs", async () => {
  await send(exporterOf('other'), 'p1', [put('kept', 'kept'), pair('kept', 1)]);
  const exporter = exporterOf('s3');
  await send(exporter, 'p1', [put('n1', 'one'), pair('x', 1)]);
  await send(exporter, 'p2', [{ op: 'drop', table: 'pair' }]);
  expect([await notes('s3'), await pairs('s3')]).toEqual([[{ id: 'n1', text: 'one' }], []]);
  await send(exporter, 'p3', [{ op: 'clear' }, pair('y', 2)], true);
  expect([await notes('s3'), await pairs('s3')]).toEqual([[], [{ a: 'y', b: 2 }]]);
  expect([await notes('other'), await pairs('other')]).toEqual([[{ id: 'kept', text: 'kept' }], [{ a: 'kept', b: 1 }]]);
});

test('a dropped column is set to null for the space, and tables without a destination are skipped', async () => {
  await send(exporterOf('other4'), 'p1', [put('kept', 'kept')]);
  const exporter = exporterOf('s4');
  await send(exporter, 'p1', [put('n1', 'one')]);
  await send(exporter, 'p2', [
    { op: 'drop', table: 'note', columns: ['text'] },
    { op: 'put', table: 'tag', key: { id: 't1' }, row: { id: 't1' } },
    { op: 'drop', table: 'tag' },
  ]);
  expect(await exporter.position()).toBe('p2');
  expect(await notes('s4')).toEqual([{ id: 'n1', text: null }]);
  expect(await notes('other4')).toEqual([{ id: 'kept', text: 'kept' }]);
});

test('a destination named with a double quote takes rows of several columns, updating each and clearing each one leaving sync', async () => {
  const exporter = exporterOf('s10', { wide: 'exported "wide"' });
  const wide = (id: string, text: string, rank: number) => ({ op: 'put' as const, table: 'wide', key: { id }, row: { id, text, rank } });
  await send(exporter, 'p1', [wide('w1', 'one', 1), wide('w2', 'two', 2)]);
  await send(exporter, 'p2', [wide('w1', 'uno', 10)]);
  const rows = async () =>
    (await db.prepare('SELECT id, text, rank FROM "exported ""wide""" WHERE space = ? ORDER BY id').bind('s10').all()).results;
  expect(await rows()).toEqual([
    { id: 'w1', text: 'uno', rank: 10 },
    { id: 'w2', text: 'two', rank: 2 },
  ]);
  await send(exporter, 'p3', [{ op: 'drop', table: 'wide', columns: ['text', 'rank'] }]);
  expect(await rows()).toEqual([
    { id: 'w1', text: null, rank: null },
    { id: 'w2', text: null, rank: null },
  ]);
});

// A new release reading the text another way would export every space from scratch.
test('the position row names the exported tables sorted by synced table name, however tables lists them', async () => {
  await send(exporterOf('s11', { pair: 'exported_pair', note: 'exported_note' }), 'p1', []);
  const [row] = (await db.prepare('SELECT tables FROM syncline_export_position WHERE space = ?').bind('s11').all()).results;
  expect(row).toEqual({ tables: '[["note","exported_note"],["pair","exported_pair"]]' });
});

test('a chunk dropping a key range throws and writes nothing, as exports read every row', async () => {
  const exporter = exporterOf('s12');
  await send(exporter, 'p1', [put('n1', 'one')]);
  const range = { op: 'drop' as const, table: 'note', range: { key: ['id'], after: { id: 'a' } } };
  await expect(send(exporter, 'p2', [put('n2', 'two'), range])).rejects.toThrow('An export chunk dropped a key range of note');
  expect([await exporter.position(), await notes('s12')]).toEqual(['p1', [{ id: 'n1', text: 'one' }]]);
});

test('a synced column named space, in any case, throws and writes nothing, as space holds the space name, until it leaves sync', async () => {
  const exporter = exporterOf('s6');
  const row = { id: 'n1', Space: 'mine' };
  await expect(send(exporter, 'p1', [{ op: 'put', table: 'note', key: { id: 'n1' }, row }])).rejects.toThrow('space');
  await expect(send(exporter, 'p1', [{ op: 'del', table: 'pair', key: { space: 'x', b: 1 } }])).rejects.toThrow('space');
  expect(await exporter.position()).toBeUndefined();
  // Taking the column out of sync, the way out, then exports: D1 never held it, so its drop clears nothing.
  await send(exporter, 'p1', [put('n1', 'one'), { op: 'drop', table: 'note', columns: ['SPACE', 'text'] }]);
  expect(await notes('s6')).toEqual([{ id: 'n1', text: null }]);
  await send(exporter, 'p2', [{ op: 'drop', table: 'note', columns: ['Space'] }]);
  expect(await exporter.position()).toBe('p2');
});

test('changing tables exports from scratch, and a late first chunk of the previous tables then throws and writes nothing', async () => {
  const previous = exporterOf('s7');
  await send(previous, 'p1', [put('n1', 'one')]);
  expect(await exporterOf('s7', { pair: 'exported_pair', note: 'exported_note' }).position()).toBe('p1');
  // The object before a deploy changing tables claims the space for a first chunk that arrives after the new tables exported.
  const late = exporterOf('s7', { note: 'exported_note' });
  expect(await late.position()).toBeUndefined();
  const widened = exporterOf('s7', { ...tables, tag: 'exported_note' });
  expect(await widened.position()).toBeUndefined();
  await send(widened, 'q1', [{ op: 'clear' }, put('n1', 'uno')]);
  await expect(late.write({ from: undefined, next: 'x', reset: false, patch: [{ op: 'clear' }] })).rejects.toThrow('claimed');
  expect(await widened.position()).toBe('q1');
  expect(await notes('s7')).toEqual([{ id: 'n1', text: 'uno' }]);
});

test('of two exporters of different tables on one space, a write after the other claimed the space throws and writes nothing', async () => {
  const first = exporterOf('s8', { note: 'exported_note' });
  const second = exporterOf('s8', { pair: 'exported_pair' });
  const from = await first.position();
  await send(second, 'q1', [pair('x', 1)]);
  await expect(first.write({ from, next: 'p1', reset: false, patch: [put('n1', 'one')] })).rejects.toThrow('claimed');
  expect(await notes('s8')).toEqual([]);
});

test('a caught-up chunk with no operations throws once another run claimed the space, and the exporter then claims again', async () => {
  const exporter = exporterOf('s9');
  await send(exporter, 'p1', [put('n1', 'one')]);
  const from = await exporter.position();
  await exporterOf('s9').position();
  await expect(exporter.write({ from, next: 'p2', reset: false, patch: [] })).rejects.toThrow('claimed');
  await send(exporter, 'p2', []);
  expect(await exporter.position()).toBe('p2');
});

test('a row with a column its destination lacks throws and writes nothing, so the export retries until the table gains it', async () => {
  const exporter = exporterOf('s5');
  await expect(
    send(exporter, 'p1', [put('n1', 'one'), { op: 'put', table: 'note', key: { id: 'n2' }, row: { id: 'n2', due: 1 } }]),
  ).rejects.toThrow('due');
  expect(await exporter.position()).toBeUndefined();
  expect(await notes('s5')).toEqual([]);
});

test('an object without a name exports nothing and throws, so the export retries', async () => {
  const exporter = d1Exporter(db, env.SPACE.newUniqueId(), { tables });
  await expect(exporter.position()).rejects.toThrow('This space has no name to export under');
  await expect(exporter.write({ from: undefined, next: 'p1', reset: false, patch: [put('n1', 'one')] })).rejects.toThrow(
    'This space has no name to export under',
  );
});

test('d1Exporter takes tables mapping synced tables to D1 table names, or throws naming tables', async () => {
  const id = env.SPACE.idFromName('hostile');
  await eachHostile([{ note: 'notes' }, { note: '' }, { note: 'a\0b' }, { note: '\uD800' }, { note: 1 }], (tables) => {
    const build = () => d1Exporter(env.EXPORTS, id, { tables: tables as Record<string, string> });
    const named = (value: unknown) => typeof value === 'string' && value !== '' && value.isWellFormed() && !value.includes('\0');
    const record = typeof tables === 'object' && tables !== null && [Object.prototype, null].includes(Object.getPrototypeOf(tables));
    if (record && Object.values(tables as object).every(named)) expect(build).not.toThrow();
    else expect(build).toThrow('tables');
  });
});
