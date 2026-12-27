import { Server } from '../../src/cloud/server.ts';
import { Space } from '../../src/cloud/space.ts';
import type { SyncStatus } from '../../src/expo/status.ts';
import { protocolVersion } from '../../src/protocol/version.ts';
import { keys, schema, serverInc, snapshot, tables, writes } from '../support/test-counter.ts';
import { Device } from '../support/test-device.ts';
import { flush } from '../support/test-drive.ts';
import { type Cloud as Endpoint, privateCloud } from '../support/test-entry.ts';
import { type CloudEnd, Network } from '../support/test-network.ts';
import { random } from '../support/test-random.ts';
import { bucketsOf, createProject, project, rowsOf, SharedCloud, subscriptionNames } from '../support/test-shared-cloud.ts';
import { picker } from '../support/test-skeleton.ts';
import { cloudStorage, deviceStorage, faultable } from '../support/test-storage.ts';
import { Connection } from '../support/test-sync.ts';

// A device of one space on a clock of its own, which moves only when told to, to when the next timer is due. The device, its connection,
// and the cloud are the real ones; a test says what the app calls and what the network, the tokens, and the device's storage do.

type Pick = ReturnType<typeof picker>;
/** The cloud side of a space, and whether a device's storage holds what it does. */
type Cloud = {
  endpoint(): Endpoint;
  write(): void;
  redeploy(): void;
  calm(): void;
  same(storage: ReturnType<typeof deviceStorage>): boolean;
};

/** A call that waits for the device to catch up: the writes pending when it was made, and how it ended. */
type Waiting = { pending: string[]; caughtUp: boolean; ended?: 'caught up' | 'failed' };

function privateCloudOf(network: () => Network, pick: Pick): Cloud {
  const storage = cloudStorage(...schema);
  const serve = () => new Server<CloudEnd>(network().sockets(), new Space(storage, tables, { pushRows: 2 }), 400);
  let server = serve();
  let labels = 0;
  return {
    endpoint: () => privateCloud(server),
    write: () => {
      labels += 1;
      server.mutate((tx) => serverInc(tx, pick(keys) as string, `s${labels}`));
    },
    redeploy: () => {
      network().restart();
      server = serve();
    },
    calm: () => undefined,
    same: (local) => JSON.stringify(snapshot(local)) === JSON.stringify(snapshot(storage)),
  };
}

function sharedCloudOf(network: () => Network, pick: Pick, draw: () => number): Cloud {
  const name = pick(subscriptionNames) as string;
  const cloud = new SharedCloud(network(), draw, [name]);
  const rows = (storage: ReturnType<typeof deviceStorage>) =>
    JSON.stringify(storage.sql.exec('SELECT id, status, title, team FROM project ORDER BY id').toArray());
  return {
    endpoint: () => cloud.endpoint,
    write: () => cloud.write(),
    redeploy: () => (pick([true, false]) ? cloud.restartShard() : cloud.deploy()),
    calm: () => cloud.calm(),
    same: (storage) => rows(storage) === JSON.stringify(rowsOf(cloud.storage, cloud.definition(), bucketsOf(name))),
  };
}

export class Operated {
  readonly network: Network;
  readonly cloud: Cloud;
  readonly connection: Connection;
  readonly faults: ReturnType<typeof faultable>;
  readonly calls: Waiting[] = [];
  /** What the device asked of the app and the network since last set to none. */
  asked = { tokens: 0, pulls: 0, sockets: 0 };
  /** What becomes of the next token asked for: given, by name, refused (undefined), or, 'never', not answered. */
  token: () => string | undefined = () => 'valid';
  started = false;
  clock = 0;
  readonly #timers = new Set<{ due: number; run: () => void }>();
  readonly #storage = deviceStorage(...schema, createProject);
  readonly #device: Device;
  readonly #mirror;
  readonly #private: boolean;
  #open: { close: () => void; done: Promise<unknown> } | undefined;
  #labels = 0;

  constructor(seed: number, kind: 'private' | 'shared', uploadDelay: number | undefined) {
    const draw = random(seed);
    const pick = picker(draw);
    this.#private = kind === 'private';
    this.network = new Network(pick, () => this.cloud.endpoint());
    this.cloud = this.#private ? privateCloudOf(() => this.network, pick) : sharedCloudOf(() => this.network, pick, draw);
    this.#device = new Device(this.#storage, this.#private ? tables : []);
    this.#mirror = this.#private ? this.#device.private : this.#device.shared('cabinet', [project], 'owner');
    this.faults = faultable(this.#storage);
    const { socket, fetch } = this.network.options(0);
    this.connection = new Connection(this.#mirror, {
      url: 'https://sync.test/cabinet/0',
      random: draw,
      ...(uploadDelay !== undefined && { uploadDelay }),
      token: () => {
        this.asked.tokens += 1;
        const token = this.token();
        if (token === 'never') return new Promise(() => undefined);
        return token === undefined ? Promise.reject(new Error('failed to get token')) : Promise.resolve(token);
      },
      socket: (url, protocols) => {
        this.asked.sockets += 1;
        return socket(url, protocols);
      },
      fetch: (url, init) => {
        this.asked.pulls += 1;
        return fetch(url, init);
      },
      schedule: (run, delay) => {
        const timer = { due: this.clock + delay, run };
        this.#timers.add(timer);
        return () => this.#timers.delete(timer);
      },
    });
    this.connection.onStatus((status) => {
      if (caughtUp(status)) for (const call of this.calls) call.caughtUp = true;
    });
  }

  get writing() {
    return this.#open !== undefined;
  }

  /** When the next timer is due. */
  get due() {
    return [...this.#timers].reduce((first, { due }) => Math.min(first, due), Number.POSITIVE_INFINITY);
  }

  /** Lets the device work through what it has in hand, with the timers due by now. */
  readonly rest = async () => {
    await flush();
    for (let timer = this.#next(this.clock); timer; timer = this.#next(this.clock)) {
      timer.run();
      await flush();
    }
  };

  #next(by: number) {
    const timer = [...this.#timers].filter(({ due }) => due <= by).sort((a, b) => a.due - b.due)[0];
    if (timer) this.#timers.delete(timer);
    return timer;
  }

  /** Moves the clock to when the next timer is due; returns whether another is due after it. */
  readonly pass = async () => {
    if (this.#timers.size > 0) this.clock = Math.max(this.clock, this.due);
    await this.rest();
    return this.#timers.size > 0;
  };

  /** `start()` or `stop()`, as the app going to the background and back calls them. */
  run(started: boolean) {
    this.started = started;
    if (started) this.connection.start();
    else this.connection.stop();
  }

  pending() {
    return this.#private ? this.#device.private.pending().map(({ client, id }) => `${client}/${id}`) : [];
  }

  /** `sync()`, or `resync()`, dropping pending writes or not. */
  call(resync?: { discardPending: boolean }) {
    const waiting: Waiting = { pending: this.pending(), caughtUp: caughtUp(this.connection.status()) };
    this.calls.push(waiting);
    (resync ? this.connection.resync(resync) : this.connection.sync()).then(
      () => {
        waiting.ended = 'caught up';
      },
      () => {
        waiting.ended = 'failed';
      },
    );
  }

  /** A write of the app, left open if `open`. */
  write(open: boolean) {
    if (!this.#private || this.#open) return;
    this.#labels += 1;
    const { promise, resolve } = Promise.withResolvers<void>();
    // A storage fault fails the write
    const done = writes.inc(this.#device, keys[this.#labels % keys.length] as string, `t${this.#labels}`, promise).catch(() => undefined);
    this.#open = { close: resolve, done };
    if (!open) return this.commit();
  }

  /** Commits the write left open. */
  async commit() {
    const open = this.#open;
    this.#open = undefined;
    open?.close();
    await open?.done;
  }

  /** The calls that ended, taken from those waiting. */
  ended() {
    const ended = this.calls.filter((call) => call.ended);
    this.calls.splice(0, this.calls.length, ...this.calls.filter((call) => !call.ended));
    return ended;
  }

  /** Makes the cloud speak a version of the protocol. */
  speak(version: number) {
    this.network.cloudVersion = version;
  }

  /** Ends the faults, with the app running and no write left open. */
  async calm() {
    await this.commit();
    this.token = () => 'valid';
    this.speak(protocolVersion);
    this.cloud.calm();
    this.run(true);
    await this.rest();
  }

  /** Whether the device holds what the cloud does, with nothing left to upload, on a connection that is not lost unnoticed. */
  converged() {
    const level = !this.#private || this.pending().length === 0;
    return (
      level && !this.network.silent(0) && !this.#mirror.behind() && this.connection.status().connected && this.cloud.same(this.#storage)
    );
  }

  close() {
    this.run(false);
    this.#device.close();
  }
}

const caughtUp = ({ connected, downloading, pending }: SyncStatus) => connected && !downloading && pending === 0;
