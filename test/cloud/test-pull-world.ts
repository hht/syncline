import { expect } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';
import { Commits } from '../../src/cloud/commits.ts';
import { decodePosition, landedAt, type Position } from '../../src/cloud/position.ts';
import { type Begun, Reader } from '../../src/cloud/reader.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Op, PullRange } from '../../src/protocol/messages.ts';
import { opChars } from '../../src/protocol/size.ts';
import { queryOf, scanOf } from '../../src/sqlite/storage.ts';
import { random } from '../support/test-random.ts';
import { cloudStorage } from '../support/test-storage.ts';
import { broken, type PullSpace } from './test-pull-premises.ts';
import { bucketOf, heldBy, idOf, names, rulesOf, size, tables } from './test-pull-rules.ts';

// A random space, private or shared, written to and deployed with other tables and rules while devices pull from it, telling each chunk of
// the real reader as the Lean definition of a pull takes and gives it.

/** Characters of each operation: see Pull.ChunkInput. */
const row = { id: '0', n: '', b: '1' };
const range = (bounds: object) => opChars({ op: 'drop', table: 'a', range: { key: ['id'], ...bounds } });
const sizes = [
  opChars({ op: 'drop', table: 'a' }),
  range({}),
  range({ after: { id: '0' } }) - range({}),
  range({ until: { id: '0' } }) - range({}),
  opChars({ op: 'put', table: 'a', key: { id: '0' }, row }),
  opChars({ op: 'del', table: 'a', key: { id: '0' } }),
];

/** Lean reads a tuple as a pair within a pair. */
const nested = ([first, ...rest]: unknown[]): unknown => (rest.length === 0 ? first : [first, nested(rest)]);

type Bound = { id: string } | undefined;
const keyOf = (bound: unknown) => (bound === undefined ? null : Number((bound as { id: string }).id));

const boundsOf = (op: Op): [Bound, Bound] => {
  const { after, until } = ('range' in op ? op.range : {}) as { after?: Bound; until?: Bound };
  return [after, until];
};

const simple = (op: Op) => {
  if (op.op === 'clear') return ['clear'];
  const table = names.indexOf(op.table);
  if (op.op === 'drop') return ['drop', table, ...boundsOf(op).map(keyOf)];
  return op.op === 'put' ? ['put', table, keyOf(op.key), Number(op.row.n)] : ['del', table, keyOf(op.key)];
};

/** What the definition takes, and what it answers, as far as a test reads them. */
export type ChunkInput = ReturnType<typeof positionOf> & Record<string, unknown>;
export type ChunkAnswer = {
  ops: unknown[][];
  done: boolean;
  position: { from: number | null; to: number; scan: unknown[] | null; at: number; skip: number } | null;
};

/** A device: its rows, the version and buckets it landed with, and its pull under way. */
type Device = {
  rows: Map<string, string>;
  version: { version: number; nonce: number } | null;
  landed: number[];
  sub: number[];
  next?: string;
  added: number[];
};

export class PullWorld {
  readonly #next: () => number;
  readonly #storage = cloudStorage(...names.map((name) => `CREATE TABLE ${name} (id TEXT PRIMARY KEY, n TEXT NOT NULL, b TEXT NOT NULL)`));
  readonly #shared: boolean;
  #synced: number[] = [0, 1];
  #rules = 0;
  #space!: Space;
  #before: PullSpace;
  readonly inputs: ChunkInput[] = [];
  readonly answers: ChunkAnswer[] = [];

  constructor(seed: number) {
    this.#next = random(seed);
    this.#shared = seed % 2 === 0;
    this.#deploy();
    this.#before = this.#input();
  }

  pick(count: number) {
    return Math.floor(this.#next() * count);
  }

  #deploy() {
    const shared = this.#shared ? { shared: { buckets: this.#rulesNow(), chunkRows: 2 } } : {};
    this.#space = new Space(this.#storage, this.#tables(), shared);
  }

  #tables() {
    return tables.filter((_, index) => this.#synced.includes(index));
  }

  #rulesNow() {
    const all = rulesOf(this.#rules);
    const kept = (rule: object) => Object.fromEntries(Object.entries(rule).filter(([name]) => this.#synced.includes(names.indexOf(name))));
    return Object.fromEntries(Object.entries(all).map(([name, rule]) => [name, kept(rule)]));
  }

  /** Deploys other tables, or other rules. */
  redeploy() {
    if (this.#shared && this.pick(2) === 0) this.#rules = 1 - this.#rules;
    else this.#synced = [0, 1, 2].filter((index) => index === 0 || this.pick(3) > 0);
    this.#deploy();
    this.#checkPremises();
  }

  write() {
    this.#space.mutate((tx) => {
      for (let changes = 1 + this.pick(3); changes > 0; changes -= 1) {
        const table = tables[this.#synced[this.pick(this.#synced.length)] as number] as (typeof tables)[0];
        const id = String(this.pick(size));
        if (this.pick(4) === 0) tx.delete(table, { id });
        else tx.upsert(table, { id, n: String(10 ** this.pick(3) + this.pick(9)), b: String(1 + this.pick(3)) });
      }
    });
    this.#checkPremises();
  }

  /** The proofs take it as given how a space's records come about: held to the real ones here. */
  #checkPremises() {
    const after = this.#input();
    expect(broken(this.#before, after)).toEqual([]);
    this.#before = after;
  }

  #all(sql: string) {
    return this.#storage.sql.exec(sql).toArray() as Record<string, unknown>[];
  }

  /** The buckets each row is in, a private space having one. */
  #stored() {
    return names.flatMap((name, table) =>
      this.#all(`SELECT id, n, b FROM ${name}`).map(({ id, n, b }): [number, number, number, number[]] => {
        const own = this.#shared ? [0, 1, 2].filter((bucket) => heldBy(this.#rules, bucket, name).includes(String(b))) : [0];
        return [table, Number(id), Number(n), own];
      }),
    );
  }

  /** What Pull.ChunkInput takes of the space. */
  #input(): PullSpace {
    const since = new Map(this.#all('SELECT tbl, since FROM _syncline_scope').map(({ tbl, since }) => [String(tbl), Number(since)]));
    const records = this.#all('SELECT version, keys FROM _syncline_commit WHERE version > 0 ORDER BY version');
    expect(records.map(({ version }) => version)).toEqual(records.map((_, index) => index + 1));
    const own = (buckets: string[] | undefined) => (this.#shared ? (buckets ?? []).map(bucketOf) : [0]);
    const commits = records.map(({ keys }) =>
      (JSON.parse(String(keys)) as [string, { id: string } | null, string[]?][]).map(
        ([table, key, buckets]): PullSpace['commits'][0][0] => [
          names.indexOf(table),
          key && Number(key.id),
          key === null ? [] : own(buckets),
        ],
      ),
    );
    return {
      tables: names.length,
      size,
      rows: this.#stored(),
      synced: this.#synced,
      covers: names.flatMap((name, table) =>
        [0, 1, 2].flatMap((bucket) => (!this.#shared || heldBy(this.#rules, bucket, name) ? [[table, bucket] as [number, number]] : [])),
      ),
      since: names.map((name) => since.get(name) ?? 0),
      commits,
    };
  }

  device(): Device {
    return { rows: new Map(), version: null, landed: [], sub: this.#subscription(), added: [] };
  }

  #subscription() {
    return this.#shared ? [0, 1, 2].filter(() => this.pick(3) > 0) : [0];
  }

  /** Starts a pull as a space does: in full without a version or once a bucket is gone, else from the version. */
  #begin(reader: Reader, commits: Commits, device: Device): Begun {
    const watermark = this.#shared ? commits.watermark() : commits.head();
    if (!device.version || device.landed.some((bucket) => !device.sub.includes(bucket))) {
      device.rows.clear();
      device.added = [];
      return { position: reader.start(null, watermark), fresh: true };
    }
    device.added = device.sub.filter((bucket) => !device.landed.includes(bucket));
    const ranges: PullRange[] = this.#shared || this.pick(2) > 0 ? [] : [this.#damage(device)];
    const to = watermark.version > device.version.version ? watermark : device.version;
    return {
      position: { ...reader.start(device.version, to, ranges), ...(device.added.length > 0 && { added: true as const }) },
      fresh: true,
    };
  }

  /** Spoils a device's rows within a range, giving the range to pull again. */
  #damage(device: Device): PullRange {
    const table = names[this.pick(2)] as string;
    const [low, high] = [this.pick(size), this.pick(size)].sort((a, b) => a - b) as [number, number];
    const after = this.pick(3) > 0 ? { id: String(low) } : undefined;
    const until = this.pick(3) > 0 ? { id: String(high) } : undefined;
    for (let key = 0; key < size; key += 1)
      if ((!after || key > low) && (!until || key <= high) && this.pick(2) === 0) device.rows.set(`${table}${key}`, 'spoiled');
    return { table, ...(after && { after }), ...(until && { until }) };
  }

  /** Pulls one chunk, of at most `rows` rows read, or of any number. */
  pull(device: Device, rows: number) {
    const query = queryOf(this.#storage);
    const scan = scanOf(this.#storage);
    const commits = new Commits(query, scan, { chunkRows: this.#shared ? 2 : undefined });
    const reader = new Reader(query, scan, this.#tables(), commits);
    // A device goes on from where its last pull ended, or begins from its version
    if (device.next === undefined && device.version && this.pick(4) === 0) {
      device.added = [];
      device.next = landedAt(device.version);
    } else if (device.next === undefined) device.sub = this.#subscription();
    const resumed = device.next === undefined ? undefined : reader.resume(device.next);
    if (device.next !== undefined) expect(resumed).toBeDefined();
    const begun = resumed ? { position: resumed, fresh: false } : this.#begin(reader, commits, device);
    const { position } = begun;
    const chars = 1 + this.pick(700);
    const subscription = device.sub.map(idOf);
    const visible = this.#visible(subscription, device);
    const read = reader.read(begun, { rows, chars }, visible ? { visible } : {});
    // Each row sent was read, so a chunk that stops for the rows it read sends no more than those
    expect(read.ops.filter(({ op }) => op === 'put' || op === 'del').length).toBeLessThanOrEqual(rows);
    const given = begun.fresh && position.full ? opChars({ op: 'clear' }) : 0;
    const { rows: held, commits: made, ...space } = this.#input();
    const lists = { rows: held.map(nested), commits: made.map((entries) => entries.map(nested)) };
    this.inputs.push({
      ...space,
      ...lists,
      ...positionOf(position, device.added),
      sub: device.sub,
      chars,
      given,
      limited: rows < Number.POSITIVE_INFINITY,
      sizes: nested(sizes),
    });
    const next = 'next' in read ? positionOf(decodePosition(read.next) as Position, []) : undefined;
    this.answers.push({
      ops: read.ops.map(simple).filter(([op]) => op !== 'clear'),
      done: !next,
      position: next ? { from: next.from_, to: next.to, scan: next.scan, at: next.at_, skip: next.skip } : null,
    });
    for (const op of read.ops) land(device.rows, op);
    if ('next' in read) {
      device.next = read.next;
      return;
    }
    delete device.next;
    device.version = read.at;
    device.landed = device.sub;
    const shown = this.#stored().filter(
      ([table, , , own]) => this.#synced.includes(table) && own.some((bucket) => device.sub.includes(bucket)),
    );
    expect([...device.rows].sort()).toEqual(shown.map(([table, key, value]) => [`${names[table]}${key}`, String(value)]).sort());
  }

  #visible(subscription: string[], device: Device) {
    if (!this.#shared) return undefined;
    return { buckets: new Buckets(this.#tables(), this.#rulesNow()), subscription, added: new Set(device.added.map(idOf)) };
  }
}

function land(rows: Map<string, string>, op: Op) {
  if (op.op === 'put') rows.set(`${op.table}${op.key.id}`, String(op.row.n));
  if (op.op === 'del') rows.delete(`${op.table}${op.key.id}`);
  if (op.op !== 'drop') return;
  const [after, until] = boundsOf(op);
  for (const id of [...rows.keys()])
    if (id.startsWith(op.table) && (!after || id.slice(1) > after.id) && (!until || id.slice(1) <= until.id)) rows.delete(id);
}

/** A position as Pull.ChunkInput gives it. */
function positionOf({ full, round, scan, ranges = [], added, tail }: Position, newly: number[]) {
  const table = scan && Math.max(0, names.indexOf(scan.table));
  const started = scan && (scan.bucket !== undefined || scan.after !== undefined);
  const lane = started ? [scan.bucket === undefined ? 0 : bucketOf(scan.bucket), scan.after ? Number(scan.after.id) + 1 : 0] : null;
  return {
    from_: round.from?.version ?? null,
    to: round.to.version,
    cleared: full && round.from === null,
    ranges: ranges.map(({ table, after, until }) => nested([names.indexOf(table), keyOf(after), keyOf(until)])),
    added: added ? newly : [],
    scan: scan ? [table, lane] : null,
    at_: tail.at.version,
    skip: tail.index ?? 0,
  };
}
