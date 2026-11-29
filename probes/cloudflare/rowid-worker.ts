import { DurableObject } from 'cloudflare:workers';

/**
 * Worker for rowid.ts: each Durable Object holds one table of rows of one size, a rowid table or a WITHOUT ROWID one as Syncline creates
 * its cloud tables, and `run` fills, updates, scans, and point-reads it, answering how long each step took, the rows it billed, and the
 * database size. Steps are timed in the Worker around calls to the object, since Date.now does not advance while the object runs SQL.
 * @see https://developers.cloudflare.com/durable-objects/api/sql-storage/
 * @see https://sqlite.org/withoutrowid.html (section 4, when to use WITHOUT ROWID)
 */

type Env = { SECRET: string; PROBE: DurableObjectNamespace<RowidProbe> };
type Kind = 'rowid' | 'without';

/** Key of row `index`: UUID-shaped, in an order unrelated to the index, as random keys arrive. */
const keyOf = (index: number) =>
  `${((index * 2_654_435_761) >>> 0).toString(16).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`;

export class RowidProbe extends DurableObject<Env> {
  #read = 0;
  #written = 0;

  #exec(sql: string, ...params: SqlStorageValue[]) {
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    const rows = cursor.toArray();
    this.#read += cursor.rowsRead;
    this.#written += cursor.rowsWritten;
    return rows;
  }

  /** Billed rows of `run`, and the database size after it. */
  #billed<T>(run: () => T) {
    this.#read = 0;
    this.#written = 0;
    const value = this.ctx.storage.transactionSync(run);
    return { value, read: this.#read, written: this.#written, size: this.ctx.storage.sql.databaseSize };
  }

  ping() {
    return 0;
  }

  create(kind: Kind) {
    this.#exec(
      `CREATE TABLE IF NOT EXISTS t (id TEXT NOT NULL, body TEXT, PRIMARY KEY (id)) STRICT${kind === 'without' ? ', WITHOUT ROWID' : ''}`,
    );
    const pragma = (name: string) => {
      try {
        return this.#exec(`PRAGMA ${name}`)[0]?.[name];
      } catch (error) {
        return String(error);
      }
    };
    // The size of SQLite's storage unit sets where a row spills.
    return { size: this.ctx.storage.sql.databaseSize, blockSize: pragma('page_size') };
  }

  insert(from: number, rows: number, chars: number) {
    const body = 'x'.repeat(chars);
    return this.#billed(() => {
      for (let index = from; index < from + rows; index += 1) this.#exec('INSERT INTO t (id, body) VALUES (?, ?)', keyOf(index), body);
    });
  }

  /** Sets the body of the next `rows` rows in key order after `after`, one statement per row as server writes do; returns the last key. */
  update(after: string, rows: number, chars: number) {
    const body = 'y'.repeat(chars);
    return this.#billed(() => {
      const keys = this.#exec('SELECT id FROM t WHERE id > ? ORDER BY id LIMIT ?', after, rows).map(({ id }) => String(id));
      for (const key of keys) this.#exec('UPDATE t SET body = ? WHERE id = ?', body, key);
      return keys.at(-1) ?? '';
    });
  }

  /** Reads the next `rows` rows in key order after `after`, as a pull chunk does; returns the last key. */
  scan(after: string, rows: number) {
    return this.#billed(() => String(this.#exec('SELECT id, body FROM t WHERE id > ? ORDER BY id LIMIT ?', after, rows).at(-1)?.id ?? ''));
  }

  /** Reads `reads` rows by key, spread over the first `rows` rows. */
  point(rows: number, reads: number) {
    return this.#billed(() => {
      for (let read = 0; read < reads; read += 1) this.#exec('SELECT id, body FROM t WHERE id = ?', keyOf((read * 7919) % rows));
    });
  }

  /** Rows one insert, update, and delete of a single row bill. */
  single(chars: number) {
    const key = 'single';
    return {
      insert: this.#billed(() => this.#exec('INSERT INTO t (id, body) VALUES (?, ?)', key, 'x'.repeat(chars))).written,
      update: this.#billed(() => this.#exec('UPDATE t SET body = ? WHERE id = ?', 'z'.repeat(chars), key)).written,
      delete: this.#billed(() => this.#exec('DELETE FROM t WHERE id = ?', key)).written,
    };
  }
}

/** Runs `call` and answers how long it took, less a ping's round trip, with what it answered. */
async function timed<T>(stub: DurableObjectStub<RowidProbe>, call: () => Promise<T>) {
  let started = Date.now();
  await stub.ping();
  const ping = Date.now() - started;
  started = Date.now();
  const value = await call();
  return { ms: Math.max(0, Date.now() - started - ping), value };
}

/** Totals step results: time, billed rows, and the size after the last. */
function total(steps: { ms: number; value: { read: number; written: number; size: number } }[]) {
  return {
    ms: steps.reduce((sum, { ms }) => sum + ms, 0),
    read: steps.reduce((sum, { value }) => sum + value.read, 0),
    written: steps.reduce((sum, { value }) => sum + value.written, 0),
    size: steps.at(-1)?.value.size,
  };
}

export default {
  async fetch(request: Request, env: Env) {
    const params = new URL(request.url).searchParams;
    if (params.get('secret') !== env.SECRET) return new Response('Forbidden', { status: 403 });
    const kind = params.get('kind') === 'without' ? 'without' : 'rowid';
    const chars = Number(params.get('chars'));
    const rows = Number(params.get('rows'));
    // About 500 KB per call, at most 1,000 rows, as a pull chunk or push batch holds.
    const batch = Math.max(1, Math.min(1000, Math.floor(500_000 / chars)));
    const stub = env.PROBE.get(env.PROBE.idFromName(`${params.get('round')}-${kind}-${chars}`));
    const created = await stub.create(kind);
    const inserts = [];
    for (let from = 0; from < rows; from += batch)
      inserts.push(await timed(stub, () => stub.insert(from, Math.min(batch, rows - from), chars)));
    const scans = [];
    for (let after = ''; ; ) {
      const step = await timed(stub, () => stub.scan(after, batch));
      if (step.value.value === '') break;
      scans.push(step);
      after = step.value.value;
    }
    const points = await timed(stub, () => stub.point(rows, 500));
    const updates = [];
    for (let after = ''; ; ) {
      const step = await timed(stub, () => stub.update(after, batch, chars + 1));
      if (step.value.value === '') break;
      updates.push(step);
      after = step.value.value;
    }
    const single = await stub.single(chars);
    return Response.json({
      kind,
      chars,
      rows,
      created,
      insert: total(inserts),
      scan: total(scans),
      point: { ms: points.ms, read: points.value.read },
      update: total(updates),
      single,
    });
  },
};
