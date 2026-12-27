import { isDeepStrictEqual } from 'node:util';
import { expect, test } from 'vitest';
import { noticeFor } from '../../src/cloud/broadcast.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Chunk, Cookie, Op, Poke } from '../../src/protocol/messages.ts';
import { heldBy, idOf, names, rulesOf, size, tables } from '../cloud/test-pull-rules.ts';
import { Device, type Shared } from '../support/test-device.ts';
import { lean } from '../support/test-lean.ts';
import { random } from '../support/test-random.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Holds how a device lands chunks that may come from a cache to its Lean definition (proofs/Spec/Cached.lean), whose theorems say that it
// always shows what the space did at the version it holds, whichever copies it gets. Devices pull from a real shared space through a cache
// that keeps every copy it may and gives any of them, while the space is written to, its bucket rules change, and tables leave and enter,
// and while devices change what they subscribe to, hear of new versions, are pushed rows, and restart.

/** An event as Cached.EventInput takes it. */
type Event = {
  op: string;
  seen: number;
  sub: number[];
  clears: boolean;
  ops: { op: string; table: number; key: number; value: number }[];
  next: number;
  done: boolean;
  heard: number | null;
};
type Seen = { version: number | null; rows: number[][]; next: number | null; floor: number | null };

const none = { seen: 0, sub: [], clears: false, ops: [], next: 0, done: false };
const schema = names.map((name) => `CREATE TABLE ${name} (id TEXT PRIMARY KEY, n TEXT NOT NULL, b TEXT NOT NULL)`);
/** Characters of a chunk: few, so that pulls take several. */
const chunkChars = 130;

const simple = (op: Op) => {
  if (op.op === 'clear') return [];
  const table = names.indexOf(op.table);
  if (op.op === 'drop') return [{ op: 'drop', table, key: 0, value: 0 }];
  return [{ op: op.op, table, key: Number(op.key.id), value: op.op === 'put' ? Number(op.row.n) : 0 }];
};

/** The shared space, with what it showed every subscription at each version, and the copies cached of its chunks. */
class Cloud {
  readonly #pick: (count: number) => number;
  readonly #storage = cloudStorage(...schema);
  #synced = [0, 1, 2];
  #rules = 0;
  #space!: Space;
  readonly #shown = new Map<number, number[][]>();
  readonly #cookies = new Map<number, Cookie>();
  readonly #copies = new Map<string, { text: string; seen: number }[]>();
  /** Copies given that were computed before one the device had taken in the same pull, and before the latest. */
  stale = 0;

  constructor(pick: (count: number) => number) {
    this.#pick = pick;
    this.#deploy();
  }

  get space() {
    return this.#space;
  }

  #deploy() {
    const rules = Object.fromEntries(
      Object.entries(rulesOf(this.#rules)).map(([name, rule]) => [
        name,
        Object.fromEntries(Object.entries(rule).filter(([table]) => this.#synced.includes(names.indexOf(table)))),
      ]),
    );
    const synced = tables.filter((_, index) => this.#synced.includes(index));
    this.#space = new Space(this.#storage, synced, { shared: { buckets: rules, chunkRows: 12 } });
    this.#record();
  }

  redeploy() {
    if (this.#pick(2) === 0) this.#rules = 1 - this.#rules;
    else this.#synced = [0, 1, 2].filter((index) => index === 0 || this.#pick(3) > 0);
    this.#deploy();
  }

  write() {
    this.#space.mutate((tx) => {
      const table = tables[this.#synced[this.#pick(this.#synced.length)] as number] as (typeof tables)[0];
      const id = String(this.#pick(size));
      if (this.#pick(8) === 0) tx.delete(table, { id });
      else tx.upsert(table, { id, n: String(this.#pick(100)), b: String(1 + this.#pick(3)) });
    });
    this.#record();
  }

  /** Every row with a bit for each bucket it is in. */
  #record() {
    const rows = this.#synced.flatMap((table) => {
      const name = names[table] as string;
      const stored = this.#storage.sql.exec(`SELECT id, n, b FROM ${name} ORDER BY id`).toArray();
      return stored.map(({ id, n, b }) => {
        const own = [0, 1, 2].filter((bucket) => heldBy(this.#rules, bucket, name).includes(String(b)));
        return [table, Number(id), Number(n), own.reduce((bits, bucket) => bits | (1 << bucket), 0)];
      });
    });
    const head = this.#space.head();
    this.#cookies.set(head.version, head);
    this.#shown.set(head.version, rows);
  }

  /** A version of the space up to a few before `cookie`. */
  earlier(cookie: Cookie) {
    return this.#cookies.get(Math.max(0, cookie.version - this.#pick(4))) ?? cookie;
  }

  /** What the space showed a subscription at a version. */
  shown(version: number, sub: number[]) {
    const rows = this.#shown.get(version);
    if (!rows) throw new Error(`Version ${version} was never the space's`);
    return rows.filter(([, , , bits]) => sub.some((bucket) => ((bits as number) >> bucket) & 1)).map((row) => row.slice(0, 3));
  }

  /** Answers a request with any copy the cache holds for it, or a new one, which it keeps as the space's cache headers let it. */
  answer(request: ReturnType<Shared['pullRequest']>, sub: number[], before: number) {
    const url = JSON.stringify([request, sub]);
    const copies = this.#copies.get(url) ?? [];
    this.#copies.set(url, copies);
    let copy = this.#pick(3) > 0 ? copies[this.#pick(copies.length)] : undefined;
    if (!copy) {
      const subscription = sub.map(idOf);
      const chunk = this.#space.pullShared(request, { subscription, sub: subscription.join() }, chunkChars) as Poke | Chunk;
      if ('reset' in chunk) throw new Error('The space knows every position of its own');
      copy = { text: JSON.stringify(chunk), seen: chunk.seen as number };
      if ((request.atLeast ?? 0) <= copy.seen) copies.push(copy);
    }
    if (copy.seen < before) this.stale += 1;
    return JSON.parse(copy.text) as Poke | Chunk;
  }
}

class Script {
  readonly events: Event[] = [];
  readonly seen: Seen[] = [];
  /** Of the versions seen in the pull under way, the latest. */
  #latest = 0;
  readonly #pick: (count: number) => number;
  readonly #cloud: Cloud;
  readonly #storage = deviceStorage(...schema);
  #device!: Device;
  #mirror!: Shared;
  #sub: number[];
  /** The buckets of the chunks kept aside, if any are. */
  #aside: number[] | undefined;
  /** Chunks for another subscription than those kept aside, which went on from the rows the device held. */
  replanned = 0;
  /** Rows pushed from a version before the device's that landed. */
  past = 0;
  /** The buckets of the rows the device holds. */
  #landed: number[] = [];
  #heard: number | null = null;
  readonly #positions = new Map<string, number>();

  constructor(cloud: Cloud, pick: (count: number) => number) {
    this.#cloud = cloud;
    this.#pick = pick;
    this.#sub = this.#subscription();
    this.#open();
  }

  #open() {
    this.#device = new Device(this.#storage, []);
    this.#mirror = this.#device.shared('cabinet', tables);
  }

  #subscription() {
    return this.#pick(3) > 0 ? [0, 1, 2] : [0, 1, 2].filter(() => this.#pick(3) > 0);
  }

  /** The buckets of the rows held and maybe more, for which a pull goes on from those rows. */
  #wider() {
    return [0, 1, 2].filter((bucket) => this.#landed.includes(bucket) || this.#pick(2) === 0);
  }

  #numbered(position: string) {
    const known = this.#positions.get(position) ?? this.#positions.size;
    this.#positions.set(position, known);
    return known;
  }

  #see(event: Omit<Event, 'heard'>) {
    const version = this.#mirror.cookie()?.version ?? null;
    const rows = names.flatMap((name, table) =>
      this.#storage.sql
        .exec(`SELECT id, n FROM ${name} ORDER BY id`)
        .toArray()
        .map(({ id, n }) => [table, Number(id), Number(n)]),
    );
    const { cursor, atLeast = null } = this.#mirror.pullRequest() as { cursor?: string; atLeast?: number | null };
    if (cursor === undefined) this.#latest = 0;
    this.events.push({ ...event, heard: this.#heard });
    this.seen.push({ version, rows, next: cursor === undefined ? null : this.#numbered(cursor), floor: atLeast });
    if (version !== null) expect(rows).toEqual(this.#cloud.shown(version, this.#landed));
  }

  #taken(message: Poke | Chunk, sub: number[]) {
    const done = 'cookie' in message;
    const seen = message.seen ?? (done ? message.cookie.version : 0);
    this.#latest = Math.max(this.#latest, seen);
    if (done && !this.#mirror.staging()) this.#landed = sub;
    const { patch, next } = message;
    const clears = patch[0]?.op === 'clear';
    if (this.#aside && this.#aside.join() !== sub.join() && !clears) this.replanned += 1;
    this.#aside = this.#mirror.staging() ? sub : undefined;
    this.#see({ op: 'copy', seen, sub, clears, ops: patch.flatMap(simple), next: next === undefined ? 0 : this.#numbered(next), done });
  }

  async pull() {
    const answer = this.#cloud.answer(this.#mirror.pullRequest(), this.#sub, this.#latest);
    expect(await this.#mirror.receive(answer)).toBe(true);
    this.#taken(answer, this.#sub);
  }

  /** A shard tells the device of the head, with the rows since the point it last pushed if it can. */
  async hear() {
    const { space } = this.#cloud;
    // The point last pushed to the connection, which a pull may have brought the device past
    const base = this.#cloud.earlier(this.#mirror.cookie() ?? space.head());
    const subscription = this.#landed.map(idOf);
    const sub = subscription.join();
    const round = space.round(1000, base);
    const poke = this.#pick(2) === 0 ? noticeFor(round, { subscription, sub }) : undefined;
    const message = poke ?? { hint: round.cookie, incarnation: round.incarnation, sub };
    const cookie = this.#mirror.cookie();
    const lands = poke !== undefined && cookie !== null && !this.#mirror.staging() && cookie.version < round.cookie.version;
    if (lands && base.version < cookie.version) this.past += 1;
    if (!lands) this.#heard = Math.max(this.#heard ?? 0, round.cookie.version);
    await this.#mirror.notified(message, false);
    if (lands) this.#taken(poke, this.#landed);
    else this.#see({ op: 'hear', ...none });
  }

  async step() {
    const action = this.#pick(20);
    if (action < 14) await this.pull();
    else if (action === 17 || (action === 16 && this.#aside)) this.#sub = this.#pick(3) === 0 ? this.#subscription() : this.#wider();
    else if (action < 17) await this.hear();
    else if (action === 18 || action === 14) {
      await this.#mirror.resync();
      this.#heard = null;
      this.#aside = undefined;
      this.#see({ op: 'drop', ...none });
    } else if (action === 19 && this.#pick(3) === 0) {
      this.#device.close();
      this.#open();
      this.#heard = null;
      this.#see({ op: 'hear', ...none });
    }
  }
}

/** Spaces, each with three devices pulling through one cache. */
async function play(first: number, spaces: number) {
  const scripts: Script[] = [];
  let stale = 0;
  for (let seed = first; seed < first + spaces; seed += 1) {
    const next = random(seed);
    const pick = (count: number) => Math.floor(next() * count);
    const cloud = new Cloud(pick);
    for (let write = 0; write < 12; write += 1) cloud.write();
    const devices = [0, 1, 2].map(() => new Script(cloud, pick));
    for (let step = 0; step < 120; step += 1) {
      const action = pick(12);
      if (action < 2) cloud.write();
      else if (action === 2 && pick(4) === 0) cloud.redeploy();
      else await (devices[pick(3)] as Script).step();
    }
    stale += cloud.stale;
    scripts.push(...devices);
  }
  return { scripts, stale };
}

test('a device lands what the Lean definition says of any copies a cache gives it, and shows the space as it was at its version', async () => {
  const { scripts, stale } = await play(Number(process.env.SEED ?? 0), 120);
  const inputs = scripts.map(({ events }) => ({ tables: names.length, size, events }));
  const expected = lean('cached', inputs) as Seen[][];
  for (const [index, { events, seen }] of scripts.entries()) {
    const step = seen.findIndex((now, at) => !isDeepStrictEqual(now, expected[index]?.[at]));
    if (step >= 0) expect({ index, events: events.slice(0, step + 1), ...seen[step] }).toEqual(expected[index]?.[step]);
  }
  const every = scripts.flatMap(({ events, seen }) => events.map((event, at) => ({ event, seen: seen[at] as Seen })));
  const count = (is: (event: Event, seen: Seen) => unknown) => every.filter(({ event, seen }) => is(event, seen)).length;
  const met = {
    'copies older than one before': stale,
    'chunks for another subscription': scripts.reduce((sum, { replanned }) => sum + replanned, 0),
    'rows from before the version held': scripts.reduce((sum, { past }) => sum + past, 0),
    'last chunks too old to land': count(({ done }, { next }) => done && next !== null),
    'chunks that land': count(({ done }, { next }) => done && next === null),
    'versions asked for': count((_, { floor }) => floor !== null),
    'tables leaving': count(({ ops }) => ops.some(({ op }) => op === 'drop')),
  };
  expect(Object.entries(met).filter(([, times]) => times < 10)).toEqual([]);
});
