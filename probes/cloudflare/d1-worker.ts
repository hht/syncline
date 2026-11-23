import { d1Exporter } from '../../src/features/d1.ts';

/**
 * Worker for d1-batch.ts: writes one export chunk to D1 through d1Exporter, whose batch holds a guarded upsert per row (or one guarded
 * delete for clear, or one guarded update for a column leaving sync) and the guarded position save, and answers how long it took.
 * For `d1-batch.ts rowid`, `table=without` writes a WITHOUT ROWID table of the same columns instead, each answer carries the database size
 * after it, `op=meta` answers the rows a plain insert and update of one row bill, and `op=scan` how long reading a space's rows took.
 * @see https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
 * @see https://developers.cloudflare.com/d1/worker-api/return-object/#d1result
 */

type Env = { SECRET: string; DB: D1Database };
type Patch = Parameters<ReturnType<typeof d1Exporter>['write']>[0]['patch'];

export default {
  async fetch(request: Request, env: Env) {
    const params = new URL(request.url).searchParams;
    if (params.get('secret') !== env.SECRET) return new Response('Forbidden', { status: 403 });
    const { DB: db } = env;
    const space = params.get('space') ?? '';
    const rows = Number(params.get('rows'));
    const body = 'x'.repeat(Number(params.get('chars')));
    const offset = Number(params.get('offset') ?? 0);
    const op = params.get('op');
    const table = params.get('table') === 'without' ? 'item_without_rowid' : 'item';
    await db.batch([
      db.prepare(
        'CREATE TABLE IF NOT EXISTS syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT)',
      ),
      db.prepare('CREATE TABLE IF NOT EXISTS item (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id))'),
      db.prepare(
        'CREATE TABLE IF NOT EXISTS item_without_rowid (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id)) WITHOUT ROWID',
      ),
    ]);
    const size = async () => (await db.prepare('SELECT 1').run()).meta.size_after;
    if (op === 'meta') {
      const inserted = await db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).bind(space, crypto.randomUUID(), body).run();
      const updated = await db.prepare(`UPDATE ${table} SET body = body || 'y' WHERE space = ?`).bind(space).run();
      return Response.json({ insert: inserted.meta.rows_written, update: updated.meta.rows_written });
    }
    if (op === 'scan') {
      const started = Date.now();
      const { meta } = await db.prepare(`SELECT count(*), sum(length(body)) FROM ${table} WHERE space = ?`).bind(space).run();
      return Response.json({ ms: Date.now() - started, duration: meta.duration, read: meta.rows_read });
    }
    // The exporter reads only the name of the space's id.
    const exporter = d1Exporter(db, { name: space } as DurableObjectId, { tables: { item: table } });
    const patch: Patch =
      op === 'clear'
        ? [{ op: 'clear' }]
        : op === 'null'
          ? [{ op: 'drop', table: 'item', columns: ['body'] }]
          : Array.from({ length: rows }, (_, index) => {
              const id = `r${offset + index}`;
              return { op: 'put', table: 'item', key: { id }, row: { id, body } };
            });
    const from = await exporter.position();
    const started = Date.now();
    try {
      await exporter.write({ from, next: crypto.randomUUID(), reset: false, patch });
      const ms = Date.now() - started;
      return Response.json({ ms, statements: patch.length + 1, size: await size() });
    } catch (error) {
      return Response.json({ ms: Date.now() - started, error: String(error) });
    }
  },
};
