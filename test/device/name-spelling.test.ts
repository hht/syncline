import { type SQLiteTable, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Device, type Shared } from '../support/test-device.ts';
import { random, stepped } from '../support/test-random.ts';
import { picker } from '../support/test-skeleton.ts';
import { deviceStorage } from '../support/test-storage.ts';

// One table is one name, whatever its case: two shared spaces whose clouds spell a table's name differently, and local-only use, take the
// table from one another over releases, the app drops it in between, and spaces switch owner and stop midway through a download. Whatever
// the order, a space that opens can download, ends with every row of its download, shows no row of an earlier owner, and local-only rows
// stay until the table is dropped or a space takes it.

const spellings = ['item', 'Item', 'ITEM'];
/** A cloud never changes the case of a name, as it refuses one stored under another. */
const spelledBy = { attic: 'Item', cabinet: 'item' };
type Space = keyof typeof spelledBy;
const spaces = ['attic', 'cabinet'] as const;
const table = (name: string) => sqliteTable(name, { id: text().primaryKey() });
/** A table each space always declares, so that it opens without the shared one. */
const own = (space: string) => `${space}Own`;

type Opened = { space: Space; owner: string; names: string[]; mirror: Shared };

class Releases {
  readonly steps: string[] = [];
  readonly #storage = deviceStorage('CREATE TABLE anchor (id TEXT PRIMARY KEY)');
  readonly #owners = new Map<string, string>();
  /** Local-only rows the app wrote that must still be there. */
  #local: string[] = [];
  #count = 0;

  readonly random: () => number;
  readonly pick: <T>(items: T[]) => T | undefined;

  constructor(seed: number) {
    const next = random(seed);
    [this.random, this.pick] = [next, picker(next)];
  }

  /** The name the table is stored under, if it exists. */
  #stored() {
    const [found] = this.#storage.sql
      .exec("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'item' COLLATE NOCASE")
      .toArray();
    return found && String(found.name);
  }

  #rows(name: string) {
    return this.#storage.sql
      .exec(`SELECT id FROM ${name} ORDER BY id`)
      .toArray()
      .map(({ id }) => String(id));
  }

  #drop() {
    if (!this.#stored()) return;
    this.steps.push('the app drops the table');
    this.#storage.sql.exec('DROP TABLE item');
    this.#local = [];
  }

  async release() {
    if (this.random() < 0.35) this.#drop();
    const holder = this.pick([...spaces, 'local', 'none', 'none']);
    const spelling = this.#stored() ?? (this.pick(spellings) as string);
    const localOnly = holder === 'local' ? [table(spelling)] : [];
    this.steps.push(`release: held by ${holder}`);
    const device = new Device(this.#storage, [table('anchor')], { owner: 'alice', localOnly });
    if (localOnly.length > 0) await this.#writeLocal(device, spelling);
    for (const space of this.random() < 0.5 ? spaces : spaces.toReversed()) {
      if (this.random() < 0.4) continue;
      await this.#use(device, space, holder === space ? [spelledBy[space]] : []);
    }
    device.close();
    const stored = this.#stored();
    if (this.#local.length > 0) expect(stored && this.#rows(stored)).toEqual(expect.arrayContaining(this.#local));
  }

  /** Opens a space, and pulls none, one, or both of its chunks. */
  async #use(device: Device, space: Space, shared: string[]) {
    const opened = await this.#open(device, space, shared);
    for (let pulls = this.pick([0, 1, 2]) as number; opened && pulls > 0; pulls -= 1) await this.#pull(opened);
  }

  async #writeLocal(device: Device, name: string) {
    this.#count += 1;
    const id = `local|${this.#count}`;
    await device.write(async (execute) => execute(`INSERT INTO ${name} (id) VALUES (?)`, [id]));
    this.#local.push(id);
  }

  async #open(device: Device, space: Space, shared: string[]): Promise<Opened | undefined> {
    const owner = this.pick(['u1', 'u1', 'u2']) as string;
    const names = [own(space), ...shared];
    const refused = shared.length > 0 && ![undefined, shared[0]].includes(this.#stored());
    this.steps.push(`${space} opens for ${owner} with ${names}${refused ? ', refused' : ''}`);
    this.#owners.set(space, owner);
    const mirror = device.shared(space, names.map(table) as SQLiteTable[], owner);
    if (refused) await expect(mirror.opened()).rejects.toThrow('is stored as');
    else await mirror.opened();
    if (!refused && shared.length > 0) this.#local = [];
    this.#checkOwners();
    return refused ? undefined : { space, owner, names, mirror };
  }

  /** The cloud holds two rows of each table, declared by the device or not, and sends one of each a chunk. */
  async #pull({ space, owner, names, mirror }: Opened) {
    const { cursor, cookie } = mirror.pullRequest();
    if (cookie && !cursor) return;
    const put = (row: number) =>
      [own(space), spelledBy[space]].map(
        (name) => ({ op: 'put', table: name, key: { id: `${space}|${owner}|${row}` }, row: { id: `${space}|${owner}|${row}` } }) as const,
      );
    this.steps.push(`${space} pulls ${cursor ? 'the last' : 'the first'} chunk`);
    const chunk = cursor
      ? { base: null, cursor, cookie: { version: 1, nonce: 1 }, lmids: {}, patch: put(2) }
      : { base: null, next: 'last', patch: [{ op: 'clear' } as const, ...put(1)] };
    expect(await mirror.receive(chunk)).toBe(true);
    if (cursor) for (const name of names) expect(this.#rows(name)).toEqual([1, 2].map((row) => `${space}|${owner}|${row}`));
    this.#checkOwners();
  }

  #checkOwners() {
    const stored = this.#stored();
    for (const id of stored ? this.#rows(stored) : []) {
      const [space = '', owner] = id.split('|');
      if (space !== 'local') expect([id, owner]).toEqual([id, this.#owners.get(space)]);
    }
  }

  /** The last release retires the table: local-only rows no space took over stay. */
  retire() {
    const [local, stored] = [this.#local, this.#stored()];
    this.steps.push('retired');
    new Device(this.#storage, [table('anchor')], { owner: 'alice', retired: ['item'] }).close();
    if (local.length > 0) expect(this.#stored() && this.#rows(stored as string)).toEqual(expect.arrayContaining(local));
  }
}

test('a table declared under changing cases stays one table: its downloads complete, no earlier owner shows, and local-only rows stay', async () => {
  const first = Number(process.env.SEED ?? 0);
  for (let seed = first; seed < first + Number(process.env.RUNS ?? 1000); seed += 1) {
    const releases = new Releases(seed);
    await stepped(seed, releases.steps, async () => {
      for (let release = seed % 8; release >= 0; release -= 1) await releases.release();
      releases.retire();
    });
  }
});
