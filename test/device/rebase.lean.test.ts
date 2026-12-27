import { isDeepStrictEqual } from 'node:util';
import { type AnySQLiteColumn, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Change, Cookie, Op } from '../../src/protocol/messages.ts';
import { Device } from '../support/test-device.ts';
import { lean } from '../support/test-lean.ts';
import { random } from '../support/test-random.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Holds how a device keeps its own writes over the cloud's rows to its Lean definition (proofs/Spec/Rebase.lean), whose theorems say that it
// shows the cloud's rows with its pending writes done on them in order. The app writes SQL and restarts, changes of the cloud land whole or
// in chunks, all rows or some, confirming some writes, and now and then a row changes behind the device's back. What each write is recorded
// as, and whether it is refused, are compared too.

const a = sqliteTable('a', { id: text().primaryKey(), n: integer(), m: integer() });
const b = sqliteTable('b', { id: text().primaryKey(), a: text().references(() => a.id), n: integer() });
const c = sqliteTable('c', { id: text().primaryKey(), b: text().references(() => b.id) });
const d = sqliteTable('d', {
  id: text().primaryKey(),
  d: text().references((): AnySQLiteColumn => d.id),
  a: text().references(() => a.id),
  c: text().references(() => c.id),
});
const tables = [a, b, c, d];
const names = ['a', 'b', 'c', 'd'];
/** Columns but the key, and the table each refers to. */
const columns = [['n', 'm'], ['a', 'n'], ['b'], ['d', 'a', 'c']];
const parents: (number | undefined)[][] = [[undefined, undefined], [0, undefined], [1], [3, 0, 2]];
const schema = [
  'CREATE TABLE a (id TEXT PRIMARY KEY, n INTEGER, m INTEGER)',
  'CREATE TABLE b (id TEXT PRIMARY KEY, a TEXT, n INTEGER)',
  'CREATE TABLE c (id TEXT PRIMARY KEY, b TEXT)',
  'CREATE TABLE d (id TEXT PRIMARY KEY, d TEXT, a TEXT, c TEXT)',
];
const size = 4;

/** A statement or operation as Rebase.ChangeInput takes it. */
type Given = { op: string; table: number; key: number; values: [number, number][]; row: number[] };
type Event = {
  op: string;
  client: number;
  id: number;
  changes: Given[];
  chunked: boolean;
  confirmed: [number, number][];
  table: number;
  key: number;
  row: number[] | null;
};
type Seen = { took: boolean; asks: boolean; rows: [number, number, number[]][]; pending: [number, number, unknown[][]][] };

const none: Event = { op: '', client: 0, id: 0, changes: [], chunked: false, confirmed: [], table: 0, key: 0, row: null };

/** Values of a column stored and as numbers: 0 is null, and a reference to row v is v + 1. */
const stored = (table: number, column: number, value: number) => {
  if (value === 0) return null;
  return parents[table]?.[column] === undefined ? value : String(value - 1);
};
const numbered = (value: unknown) => {
  if (value === null || value === undefined) return 0;
  return typeof value === 'string' ? Number(value) + 1 : Number(value);
};

const records = (storage: ReturnType<typeof deviceStorage>, sql: string): Record<string, unknown>[] => storage.sql.exec(sql).toArray();

let reported: unknown[] = [];
beforeEach(() => {
  reported = [];
  vi.stubGlobal('reportError', (error: unknown) => reported.push(error));
});
afterEach(() => vi.unstubAllGlobals());

class Script {
  readonly events: Event[] = [];
  readonly seen: Seen[] = [];
  /** How often each situation came up. */
  readonly met = { 'app writes refused': 0, 'pending writes changing nothing': 0, 'landings in chunks': 0 };
  readonly #random: () => number;
  readonly #storage = deviceStorage(...schema);
  #clients = 0;
  #device: Device;
  #version = 0;

  constructor(seed: number) {
    this.#random = random(seed);
    this.#device = this.#opened();
  }

  /** The device as the app opens it, a new client each time. */
  #opened() {
    const randomUUID = () => {
      this.#clients += 1;
      return String(this.#clients);
    };
    return new Device(this.#storage, tables, { randomUUID });
  }

  #pick(count: number) {
    return Math.floor(this.#random() * count);
  }

  #value(table: number, column: number) {
    return this.#pick(parents[table]?.[column] === undefined ? 5 : size + 1);
  }

  #row(table: number) {
    return (columns[table] as string[]).map((_, column) => this.#value(table, column));
  }

  #see(event: Event, took: boolean) {
    const rows = names.flatMap((name, table) =>
      records(this.#storage, `SELECT * FROM ${name} ORDER BY id`).map((row): Seen['rows'][0] => [
        table,
        Number(row.id),
        (columns[table] as string[]).map((column) => numbered(row[column])),
      ]),
    );
    this.events.push(event);
    const [cookie] = records(this.#storage, "SELECT refetch FROM _syncline_cookie WHERE space = ''");
    const pending = this.#device.private
      .pending()
      .map(({ client, id, changes }): Seen['pending'][0] => [Number(client), id, inOrder(changes.map(recorded))]);
    this.seen.push({ took, asks: !cookie || cookie.refetch === 1, rows, pending });
  }

  /** A statement of the app on one row. */
  #statement(): Given {
    const table = this.#pick(names.length);
    const row = this.#row(table);
    const column = this.#pick(row.length);
    const op = ['del', 'patch', 'patch', 'put', 'put'][this.#pick(5)] as string;
    return { op, table, key: this.#pick(size), values: op === 'patch' ? [[column, row[column] as number]] : [], row };
  }

  async write() {
    const before = this.#device.private.pendingCount();
    const changes = Array.from({ length: 1 + this.#pick(3) }, () => this.#statement());
    const refused = await this.#device
      .write(async (execute) => {
        for (const change of changes) execute(...statement(change));
      })
      .then(
        () => undefined,
        (error: Error) => error.message,
      );
    if (refused !== undefined) {
      expect(refused).toMatch(/references \w, which is missing/);
      this.met['app writes refused'] += 1;
    }
    const last = this.#device.private.pendingCount() > before ? this.#device.private.pending().at(-1) : undefined;
    this.#see({ ...none, op: 'wrote', client: Number(last?.client ?? 0), id: last?.id ?? 0, changes }, refused === undefined);
  }

  #operation(): Given {
    const table = this.#pick(names.length);
    const kind = this.#pick(12);
    const op = kind === 0 ? 'drop' : kind < 4 ? 'del' : 'put';
    return { op, table, key: this.#pick(size), values: [], row: this.#row(table) };
  }

  /** Changes land in chunks, the app writing between them, confirming the writes of each client up to one. */
  async land() {
    const full = this.#device.private.cookie() === null || this.#pick(4) === 0;
    const changes = [
      ...(full ? [{ op: 'clear', table: 0, key: 0, values: [], row: [] }] : []),
      ...Array.from({ length: this.#pick(full ? 9 : 5) }, () => this.#operation()),
    ];
    const base = this.#device.private.cookie();
    let cursor: string | undefined;
    let sent = 0;
    while (this.#pick(3) === 0) {
      const next = `${this.#version}-${sent}`;
      const upTo = Math.min(changes.length, sent + 1 + this.#pick(3));
      const patch = changes.slice(sent, upTo).map(operation);
      expect(await this.#device.private.receive({ base, ...(cursor !== undefined && { cursor }), next, patch })).toBe(true);
      [cursor, sent] = [next, upTo];
      if (this.#pick(2) === 0) await this.write();
      if (sent === changes.length) break;
    }
    this.#version += 1;
    const cookie: Cookie = { version: this.#version, nonce: 1 };
    const confirmed = this.#device.private.pending().filter(() => this.#pick(3) === 0);
    const lmids = Object.fromEntries(confirmed.map(({ client, id }) => [client, id]));
    const patch = changes.slice(sent).map(operation);
    expect(await this.#device.private.receive({ base, ...(cursor !== undefined && { cursor }), cookie, lmids, patch })).toBe(true);
    const took = this.#device.private.cookie()?.version === cookie.version;
    if (cursor !== undefined) this.met['landings in chunks'] += 1;
    const [idle] = records(this.#storage, 'SELECT count(*) AS n FROM _syncline_pending WHERE octet_length(changeset) = 0');
    this.met['pending writes changing nothing'] += Number(idle?.n);
    const last = Object.entries(lmids).map(([client, id]): [number, number] => [Number(client), id]);
    this.#see({ ...none, op: 'land', changes, chunked: cursor !== undefined, confirmed: last }, took);
  }

  async discard() {
    const before = reported.length;
    await this.#device.private.resync(true);
    this.#see({ ...none, op: 'discard' }, reported.length === before);
  }

  /** The app restarts: its writes go on as another client's. */
  restart() {
    const before = reported.length;
    this.#device.close();
    this.#device = this.#opened();
    this.#see({ ...none, op: 'opened' }, reported.length === before);
  }

  /** Changes a row as nothing in the library does. */
  spoil() {
    const table = this.#pick(names.length);
    const key = this.#pick(size);
    const row = this.#pick(3) === 0 ? null : this.#row(table);
    records(this.#storage, `DELETE FROM ${names[table]} WHERE id = '${key}'`);
    const values = row?.map((value, column) => JSON.stringify(stored(table, column, value))?.replaceAll('"', "'"));
    if (values) records(this.#storage, `INSERT INTO ${names[table]} (id, ${columns[table]?.join()}) VALUES ('${key}', ${values.join()})`);
    this.#see({ ...none, op: 'other', table, key, row }, true);
  }

  async step() {
    const action = this.#pick(40);
    if (action < 19) await this.write();
    else if (action < 35) await this.land();
    else if (action === 35) await this.discard();
    else if (action < 38) this.restart();
    else this.spoil();
  }
}

/** The SQL of a statement of the app. */
function statement({ op, table, key, values, row }: Given): [string, unknown[]] {
  const name = names[table] as string;
  const all = columns[table] as string[];
  const id = String(key);
  if (op === 'del') return [`DELETE FROM ${name} WHERE id = ?`, [id]];
  const [[column, value] = [0, 0]] = values;
  if (op === 'patch') return [`UPDATE ${name} SET ${all[column]} = ? WHERE id = ?`, [stored(table, column, value), id]];
  const sets = all.map((column) => `${column} = excluded.${column}`).join();
  const marks = all.map(() => '?').join();
  return [
    `INSERT INTO ${name} (id, ${all.join()}) VALUES (?, ${marks}) ON CONFLICT (id) DO UPDATE SET ${sets}`,
    [id, ...row.map((value, column) => stored(table, column, value))],
  ];
}

/** A change a write was recorded as, as the definition gives it. */
function recorded(change: Change): unknown[] {
  const table = names.indexOf(change.table);
  const { id, ...row } = change.op === 'del' ? change.key : change.row;
  const values = Object.entries(row).map(([column, value]) => [(columns[table] as string[]).indexOf(column), numbered(value)]);
  return [change.op, table, Number(id), ...(change.op === 'del' ? [] : [values.sort()])];
}

/** Changes by row, which SQLite records in an order of its own. */
const inOrder = (changes: unknown[][]) => [...changes].sort(([, a, b], [, c, d]) => Number(a) - Number(c) || Number(b) - Number(d));

function operation({ op, table, key, row }: Given): Op {
  if (op === 'clear') return { op: 'clear' };
  const name = names[table] as string;
  const id = String(key);
  if (op === 'drop') return { op: 'drop', table: name };
  if (op === 'del') return { op: 'del', table: name, key: { id } };
  const values = Object.fromEntries(
    row.map((value, column) => [(columns[table] as string[])[column] as string, stored(table, column, value)]),
  );
  return { op: 'put', table: name, key: { id }, row: { id, ...values } };
}

test('a device shows the rows, and keeps the writes pending, that the Lean definition says after every write and landing', async () => {
  const scripts: Script[] = [];
  const first = Number(process.env.SEED ?? 0);
  for (let seed = first; seed < first + 150; seed += 1) {
    const script = new Script(seed);
    await script.land();
    for (let step = 0; step < 40; step += 1) await script.step();
    scripts.push(script);
  }
  const references = parents.flatMap((of, table) =>
    of.flatMap((parent, column) => (parent === undefined ? [] : [{ table, column, parent }])),
  );
  const inputs = scripts.map(({ events }) => ({ size, widths: columns.map((of) => of.length), references, events }));
  const expected = lean('rebase', inputs) as Seen[][];
  for (const [index, { events, seen }] of scripts.entries()) {
    const step = seen.findIndex((now, at) => !isDeepStrictEqual(now, expected[index]?.[at]));
    if (step >= 0) expect({ seed: first + index, events: events.slice(0, step + 1), ...seen[step] }).toEqual(expected[index]?.[step]);
  }
  const events = scripts.flatMap(({ events, seen }) => events.map((event, index) => ({ event, seen: seen[index] as Seen })));
  const refused = events.filter(({ event, seen }) => !seen.took && event.op !== 'wrote').length;
  expect(reported).toHaveLength(refused);
  const clients = (pending: Seen['pending']) => new Set(pending.map(([client]) => client)).size;
  const met = {
    'pending writes not coming undone': refused,
    'three writes pending': events.filter(({ seen }) => seen.pending.length > 2).length,
    'writes of two clients pending': events.filter(({ seen }) => clients(seen.pending) > 1).length,
    'pending writes given up': events.filter(({ event }) => event.op === 'discard').length,
  };
  const all = [met, ...scripts.map(({ met }) => met)].flatMap((counts) => Object.entries(counts));
  const total = new Map<string, number>();
  for (const [name, times] of all) total.set(name, (total.get(name) ?? 0) + times);
  expect([...total].filter(([, times]) => times === 0)).toEqual([]);
});
