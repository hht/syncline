import { d1Exporter } from '../../src/features/d1.ts';

/**
 * Worker for d1-batch.ts: writes one export chunk to D1 through d1Exporter, whose batch holds a guarded upsert per row (or one guarded
 * delete for clear, or one guarded update for a column leaving sync) and the guarded position save, and answers how long it took.
 * @see https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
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
    await db.batch([
      db.prepare(
        'CREATE TABLE IF NOT EXISTS syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT)',
      ),
      db.prepare('CREATE TABLE IF NOT EXISTS item (space TEXT NOT NULL, id TEXT NOT NULL, body TEXT, PRIMARY KEY (space, id))'),
    ]);
    // The exporter reads only the name of the space's id.
    const exporter = d1Exporter(db, { name: space } as DurableObjectId, { tables: { item: 'item' } });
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
      return Response.json({ ms: Date.now() - started, statements: patch.length + 1 });
    } catch (error) {
      return Response.json({ ms: Date.now() - started, error: String(error) });
    }
  },
};
