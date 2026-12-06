import { DurableObject } from 'cloudflare:workers';

/**
 * Worker for index-writes.ts: one Durable Object runs updates on a WITHOUT ROWID table with two indexed columns and one plain column,
 * answering the rows each statement read and wrote: whether setting a column to the value it holds still writes its index entries.
 * @see https://developers.cloudflare.com/durable-objects/api/sql-storage/
 */

type Env = { SECRET: string; PROBE: DurableObjectNamespace<IndexWritesProbe> };

export class IndexWritesProbe extends DurableObject<Env> {
  measure() {
    const sql = this.ctx.storage.sql;
    const billed = (query: string) => {
      const cursor = sql.exec(query);
      cursor.toArray();
      return { read: cursor.rowsRead, written: cursor.rowsWritten };
    };
    billed('DROP TABLE IF EXISTS t');
    billed('CREATE TABLE t (id TEXT PRIMARY KEY, w INTEGER, unit TEXT, parent TEXT, note TEXT) WITHOUT ROWID');
    billed('CREATE INDEX t_unit ON t (unit)');
    billed('CREATE INDEX t_parent ON t (parent)');
    billed("INSERT INTO t VALUES ('a', 10, 'KG', 'r', 'x')");
    return {
      changedPlain: billed("UPDATE t SET w = 20 WHERE id = 'a'"),
      unchangedIndexed: billed("UPDATE t SET w = 30, unit = 'KG' WHERE id = 'a'"),
      changedIndexed: billed("UPDATE t SET w = 40, unit = 'LBS' WHERE id = 'a'"),
      unchangedPlain: billed("UPDATE t SET w = 50, note = 'x' WHERE id = 'a'"),
      twoUnchangedIndexed: billed("UPDATE t SET w = 60, unit = 'LBS', parent = 'r' WHERE id = 'a'"),
      allUnchanged: billed("UPDATE t SET w = 60, unit = 'LBS' WHERE id = 'a'"),
      unchangedByCase: billed("UPDATE t SET w = 70, unit = CASE WHEN unit = 'LBS' THEN unit ELSE 'LBS' END WHERE id = 'a'"),
      compare: billed("SELECT unit IS NOT 'LBS' COLLATE BINARY, parent IS NOT 'r' COLLATE BINARY FROM t WHERE id = 'a'"),
    };
  }
}

export default {
  fetch: async (request, env) => {
    if (new URL(request.url).searchParams.get('secret') !== env.SECRET) return new Response('Forbidden', { status: 403 });
    return Response.json(await env.PROBE.getByName('probe').measure());
  },
} satisfies ExportedHandler<Env>;
