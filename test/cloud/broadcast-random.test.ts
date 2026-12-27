import fc from 'fast-check';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Broadcast } from '../../src/cloud/broadcast.ts';
import type { Round } from '../../src/cloud/shared.ts';
import { RecordingSocket } from '../support/test-sockets.ts';
import { cookieOf } from './test-fanout.ts';

// Checks on a real shard what the Lean definition of its pushes proves: rows it sends hold every relevant change after their base, which
// is the last point the connection was pushed. Rounds start anywhere, carry rows or not, and arrive in any order, late or twice, from a
// space rebuilt or not; answers are as old as their way back; sends fail; the shard forgets at any time. The fanout simulation plays only
// what the fanout sends, with answers made on arrival.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.stubGlobal('reportError', () => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const buckets = ['b1', 'b2'];

/** A connection of one bucket whose sends may fail. */
class Connection extends RecordingSocket {
  failing = 0;
  readonly bucket: string;

  constructor(bucket: string) {
    super();
    this.bucket = bucket;
  }

  override send(message: string) {
    if (this.failing > 0) {
      this.failing -= 1;
      throw new Error('connection lost');
    }
    super.send(message);
  }
}

type Query = { resolve: (round: Round) => void; reject: (error: Error) => void; answer: Round };

class Shard {
  readonly #sockets: Connection[] = [];
  /** Per incarnation, the bucket each version changes a row of. */
  readonly #history: string[][] = [[]];
  readonly #sent: Round[] = [];
  #queries: Query[] = [];
  #broadcast = this.#start();

  #start() {
    this.#queries = [];
    const sockets = { acceptWebSocket: (socket: Connection) => this.#sockets.push(socket), getWebSockets: () => this.#sockets };
    const latest = () => new Promise<Round>((resolve, reject) => this.#queries.push({ resolve, reject, answer: this.#head() }));
    return new Broadcast(sockets, latest);
  }

  #head(): Round {
    const { rows: _, ...head } = this.#round(0);
    return head;
  }

  get #versions() {
    return this.#history.at(-1) as string[];
  }

  /** The last `length` versions. */
  #round(length: number): Round {
    const base = Math.max(0, this.#versions.length - length);
    const rows = this.#versions.slice(base).map((bucket, index) => {
      const v = base + 1 + index;
      return { table: 't', key: { v }, row: { v }, now: [bucket], touched: [bucket] };
    });
    return { base: cookieOf(base), cookie: cookieOf(this.#versions.length), incarnation: this.#history.length, rows };
  }

  /** The shared space sends the round again later when it fails. */
  #notify(round: Round) {
    this.#broadcast.notify(round).catch(() => undefined);
  }

  readonly actions = {
    write: (n: number) => void this.#versions.push(buckets[n % 2] as string),
    rebuild: (n: number) => void (n % 4 === 0 && this.#history.push([])),
    send: (n: number) => {
      const { rows, ...round } = this.#round(n % 4);
      this.#sent.push(n % 10 === 0 || !rows ? round : { ...round, rows });
      this.#notify(this.#sent.at(-1) as Round);
    },
    resend: (n: number) => {
      const round = this.#sent[n % this.#sent.length];
      if (round) this.#notify(round);
    },
    answer: () => {
      const query = this.#queries.shift();
      query?.resolve(query.answer);
    },
    fail: () => this.#queries.shift()?.reject(new Error('overloaded')),
    connect: (n: number) => {
      const bucket = buckets[n % 2] as string;
      const cookie = cookieOf(Math.max(0, this.#versions.length - (n % 3)));
      const accepted = this.#broadcast.accept(new Connection(bucket), cookie, Number.MAX_SAFE_INTEGER, {
        subscription: [bucket],
        sub: bucket,
      });
      accepted.catch(() => undefined);
    },
    lose: (n: number) => {
      const socket = this.#sockets[n % this.#sockets.length];
      if (socket) socket.failing = 1;
    },
    /** The last answer is no longer fresh. */
    expire: () => void vi.advanceTimersByTime(6000),
    forget: () => {
      this.#broadcast = this.#start();
    },
  };

  /** Checks every message with rows, returning how many rows there were. */
  check() {
    let rows = 0;
    for (const { sent, bucket } of this.#sockets) {
      let last: unknown;
      for (const { base, cookie, hint, incarnation, patch } of sent.map((text) => JSON.parse(text))) {
        if (patch) {
          // The first message is a catch-up, based on the device's cookie
          if (last) expect({ base, incarnation }).toEqual(last);
          const relevant = (this.#history[incarnation - 1] as string[]).flatMap((of, index) => (of === bucket ? [index + 1] : []));
          const held = patch.map(({ key }: { key: { v: number } }) => key.v);
          expect(held).toEqual(expect.arrayContaining(relevant.filter((v) => base.version < v && v <= cookie.version)));
          rows += held.length;
        }
        last = { base: hint ?? cookie, incarnation };
      }
    }
    return rows;
  }
}

test('rows a shard sends leave out no relevant change after their base, whatever it forgets, hears late, or cannot ask', async () => {
  // Writes, rounds, and answers come more often than what goes wrong
  const often = ['write', 'write', 'send', 'send', 'send', 'answer', 'answer', 'connect'] as const;
  const action = fc.constantFrom(...often, ...(['resend', 'fail', 'forget', 'expire', 'rebuild', 'lose'] as const));
  const scripts = fc.array(fc.tuple(action, fc.nat(99)), { minLength: 10, maxLength: 60 });
  // Two versions and a connection of each bucket caught up with them
  const caughtUp = [
    ['write', 0],
    ['write', 1],
    ['connect', 0],
    ['answer', 0],
    ['connect', 3],
  ] as const;
  let rows = 0;
  await fc.assert(
    fc.asyncProperty(scripts, async (script) => {
      const shard = new Shard();
      for (const [name, n] of [...caughtUp, ...script]) {
        shard.actions[name](n);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      rows += shard.check();
    }),
    { numRuns: Number(process.env.RUNS ?? 2000), seed: Number(process.env.SEED ?? 3) },
  );
  // Without rows sent the test would say nothing
  expect(rows).toBeGreaterThan(2000);
});
