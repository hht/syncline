import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { SynclineBroadcast, SynclineSharedSpace } from '../../src/cloudflare/index.ts';

// Ephemeral Worker for probing platform limits (deployed by shared-write.ts, index-rebuild.ts, and aborted-writes.ts, and deleted when finished): a shared space with a single item table bucketed by owner, using the default number of broadcast shards.
// The WHERE variable, when set, filters the rule: redeploying with it makes each space build the rule's new index.
// Requests require the randomly assigned SECRET generated at deployment time to prevent unauthorized access.

type Env = {
  SHARED: DurableObjectNamespace<ProbeShared>;
  BROADCAST: DurableObjectNamespace<ProbeBroadcast>;
  SECRET: string;
  WHERE?: string;
};

const item = sqliteTable('item', { id: text().primaryKey(), owner: text().notNull(), status: text() });

/** Server write pattern: spread inserts rows each into a distinct bucket; move moves each spread row to a new bucket (leaving one, entering another); same inserts rows all into the same bucket. */
type Kind = 'spread' | 'move' | 'same';

export class ProbeShared extends SynclineSharedSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    const rule = { by: ['owner'], ...(env.WHERE && { where: env.WHERE }) };
    super(ctx, env, { schema: { item }, rules: { owner: { item: rule } }, broadcast: (bindings) => bindings.BROADCAST });
  }

  /** Returns whether bucket row counting has finished across all tables, ensuring subsequent writes adjust bucket row counts. */
  counted() {
    return (
      this.ctx.storage.sql.exec<{ left: number }>('SELECT count(*) AS left FROM _syncline_counted WHERE after IS NOT NULL').one().left === 0
    );
  }

  /** Inserts count rows from index from straight into storage, bypassing server writes, which cap rows per write: only the table matters to index-rebuild.ts. */
  fill(from: number, count: number) {
    for (let index = from; index < from + count; index += 1)
      this.ctx.storage.sql.exec(
        "INSERT INTO item (id, owner, status) VALUES (?, ?, 'open')",
        `item-${String(index).padStart(9, '0')}`,
        `owner-${index % 1000}`,
      );
  }

  /** Row count and index names of item. */
  shape() {
    const { rows } = this.ctx.storage.sql.exec<{ rows: number }>('SELECT count(*) AS rows FROM item').one();
    const indexes = this.ctx.storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'item'",
    );
    return { rows, indexes: indexes.toArray().map(({ name }) => name) };
  }

  /** Inserts count rows into bulk, a table Syncline does not declare, returning the rows written as the cursors count them. */
  bulk(from: number, count: number) {
    const { sql } = this.ctx.storage;
    sql.exec('CREATE TABLE IF NOT EXISTS bulk (id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
    let written = 0;
    for (let index = from; index < from + count; index += 1)
      written += sql.exec('INSERT INTO bulk (id, v) VALUES (?, ?)', index, ((index * 2_654_435_761) % 2 ** 32).toString(16)).rowsWritten;
    return written;
  }

  /**
   * Copies up to limit rows of bulk into sink, each after a costly computation (hexing and rewriting a megabyte), so the statement
   * writes as it goes and runs past the CPU limit on enough rows; returns the object ID, rows written as the cursor counts them, and
   * the rows sink holds, which an ended statement leaves at their count before it.
   */
  sink(limit: number) {
    const { sql } = this.ctx.storage;
    sql.exec('CREATE TABLE IF NOT EXISTS sink (id TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID');
    const costly = "length(replace(hex(zeroblob(1000000)), '00', 'x' || id))";
    const { rowsWritten } = sql.exec(`INSERT INTO sink SELECT id, ${costly} FROM bulk LIMIT ?`, limit);
    return { id: this.ctx.id.toString(), rowsWritten, held: sql.exec<{ n: number }>('SELECT count(*) AS n FROM sink').one().n };
  }

  write(kind: Kind, rows: number) {
    return this.mutate((tx) => {
      for (let index = 0; index < rows; index += 1) {
        const id = `${kind === 'same' ? 'same' : 'spread'}-${index}`;
        const owner = kind === 'same' ? 'one' : crypto.randomUUID();
        if (kind === 'move') tx.update(item, { id, owner });
        else tx.insert(item, { id, owner });
      }
    });
  }
}

export class ProbeBroadcast extends SynclineBroadcast<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, env.SHARED);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const space = url.searchParams.get('space');
    // Rejects requests when SECRET is not configured or does not match.
    if (!space || !env.SECRET || url.searchParams.get('secret') !== env.SECRET) return new Response(null, { status: 403 });
    const shared = env.SHARED.getByName(space);
    if (url.pathname === '/counted') return Response.json(await shared.counted());
    if (url.pathname === '/shape') return Response.json(await shared.shape());
    const from = Number(url.searchParams.get('from'));
    const count = Number(url.searchParams.get('count'));
    if (url.pathname === '/bulk') return Response.json(await shared.bulk(from, count));
    if (url.pathname === '/sink') return Response.json(await shared.sink(count));
    if (url.pathname === '/fill') {
      await shared.fill(from, count);
      return Response.json(true);
    }
    await shared.write(url.searchParams.get('kind') as Kind, Number(url.searchParams.get('rows')));
    return Response.json(true);
  },
} satisfies ExportedHandler<Env>;
