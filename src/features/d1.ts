import type { Op } from '../protocol/messages.ts';
import { isRecord } from '../protocol/parse.ts';
import type { Exporter } from './exports.ts';

/**
 * How an exporter copies a private space's tables into D1: each synced table into a D1 table of the same columns plus `space`, keyed
 * by the space's name, with the position in `syncline_export_position`. A chunk is one batch, which D1 runs as one transaction.
 * Every `position()` claims the space by raising its epoch, and every statement of the next chunk runs only while that claim is the
 * latest, so a chunk still on its way from a run that timed out, or from the object before a deploy, changes nothing once another run
 * has claimed the space, whatever its `from`: a fencing token, where comparing positions cannot order two first chunks. The position
 * row also names the tables exported, so changing them starts again from a full snapshot, which a position kept for other tables
 * would skip.
 * What it should not know: how chunks are read or when exports run.
 * @see https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
 * @see https://developers.cloudflare.com/d1/platform/limits/
 * @see https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html (Making the lock safe with fencing)
 * @see https://kafka.apache.org/36/javadoc/org/apache/kafka/clients/consumer/KafkaConsumer.html (Storing Offsets Outside Kafka)
 */

// Every statement binds the space as ?1 and the epoch its run claimed as ?2, and runs only while no run has claimed the space since.
// Values bind from ?3.
const claimed = '(SELECT epoch FROM syncline_export_position WHERE space = ?1) = ?2';

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

const isSpace = (name: string) => name.toLowerCase() === 'space';

/**
 * Quotes synced column names, throwing for `space` in any case: SQLite names columns case-insensitively, and `space` holds the space's
 * name.
 */
function columnsOf(table: string, names: string[]) {
  const reserved = names.find(isSpace);
  if (reserved !== undefined) throw new Error(`Synced column ${table}.${reserved} cannot be exported to D1: space holds the space's name`);
  return names.map(quoted);
}

/** The statements that write op into its destination tables: none for tables without one. */
function statementsOf(db: D1Database, at: unknown[], tables: Record<string, string>, op: Op): D1PreparedStatement[] {
  if (op.op === 'clear') return Object.values(tables).map((table) => wipe(db, at, table));
  const table = Object.hasOwn(tables, op.table) ? tables[op.table] : undefined;
  if (table === undefined) return [];
  if (op.op === 'put') {
    const names = Object.keys(op.row);
    const columns = columnsOf(op.table, names);
    const updates = columns.filter((_, index) => !Object.hasOwn(op.key, names[index] as string));
    const conflict = updates.length === 0 ? 'NOTHING' : `UPDATE SET ${updates.map((c) => `${c} = excluded.${c}`).join(', ')}`;
    const sql =
      `INSERT INTO ${quoted(table)} (space, ${columns.join(', ')}) ` +
      `SELECT ?1, ${columns.map((_, index) => `?${index + 3}`).join(', ')} WHERE ${claimed} ON CONFLICT DO ${conflict}`;
    return [db.prepare(sql).bind(...at, ...Object.values(op.row))];
  }
  if (op.op === 'del') {
    const matching = columnsOf(op.table, Object.keys(op.key)).map((column, index) => `${column} = ?${index + 3}`);
    const sql = `DELETE FROM ${quoted(table)} WHERE space = ?1 AND ${matching.join(' AND ')} AND ${claimed}`;
    return [db.prepare(sql).bind(...at, ...Object.values(op.key))];
  }
  // A column leaving sync is cleared, as a rescan of the table or a reset snapshot, which put rows without it, would leave it. A synced
  // column named space was never exported, so its leaving clears nothing.
  if ('columns' in op && op.columns) {
    const cleared = op.columns.filter((name) => !isSpace(name)).map((name) => `${quoted(name)} = NULL`);
    if (cleared.length === 0) return [];
    return [db.prepare(`UPDATE ${quoted(table)} SET ${cleared.join(', ')} WHERE space = ?1 AND ${claimed}`).bind(...at)];
  }
  // Key ranges are dropped only for devices that asked for a range; exports read every row.
  if ('range' in op) throw new Error(`An export chunk dropped a key range of ${op.table}`);
  return [wipe(db, at, table)];
}

const wipe = (db: D1Database, at: unknown[], table: string) =>
  db.prepare(`DELETE FROM ${quoted(table)} WHERE space = ?1 AND ${claimed}`).bind(...at);

/**
 * Returns an exporter copying the private space `id` names into D1: `tables` maps each exported synced table to its D1 table, which
 * holds a `space` column, holding the space's name, and every synced column under its name, keyed by `space` and the synced primary
 * key. `syncline_export_position (space TEXT PRIMARY KEY, epoch INTEGER NOT NULL, tables TEXT, position TEXT)` stores each space's
 * position with `tables`, so a changed `tables` exports each space from scratch at its next export. One exporter exports a space into
 * a database: another, of other tables or another Durable Object class reusing the name, claims the space in turn, exporting from
 * scratch each time and throwing only when their runs overlap. Deleting a position row restarts its epoch, so rows are kept. A synced
 * column the D1 table lacks makes the export throw and retry, writing nothing, until the table has it; a column leaving sync is set to
 * null, so its D1 column must allow null by then. A synced column named `space` throws until it leaves sync. A table takes at most 98
 * columns, as D1 binds at most 100 parameters to a statement.
 * The name is read when an export runs, which throws for an object without one (Cloudflare gives the name only to objects reached by
 * a name of at most 1,024 bytes), so the export retries instead of writing under another key.
 * @see https://developers.cloudflare.com/durable-objects/api/id/#name
 */
export function d1Exporter(db: D1Database, id: DurableObjectId, { tables }: { tables: Record<string, string> }): Exporter {
  // Another value would export nothing, or write under a name the text of a number or a replaced lone surrogate makes
  const named = (name: unknown) => typeof name === 'string' && name !== '' && name.isWellFormed() && !name.includes('\0');
  if (!(isRecord(tables) && Object.values(tables).every(named)))
    throw new TypeError('d1Exporter tables must map synced table names to D1 table names, each well-formed non-empty text without NUL');
  const exported = JSON.stringify(Object.entries(tables).sort(([a], [b]) => (a < b ? -1 : 1)));
  // The epoch the latest position() claimed: a run asks for the position and then writes the chunk read from it.
  let epoch: number | undefined;
  const space = () => {
    if (id.name === undefined) throw new Error('This space has no name to export under: reach it with getByName');
    return id.name;
  };
  return {
    position: async () => {
      const claim =
        'INSERT INTO syncline_export_position (space, epoch) VALUES (?1, 1) ON CONFLICT DO UPDATE SET epoch = epoch + 1 ' +
        'RETURNING epoch, tables, position';
      // An upsert with RETURNING returns the row it wrote.
      const row = (await db.prepare(claim).bind(space()).first()) as { epoch: number; tables: string | null; position: string | null };
      epoch = row.epoch;
      return row.tables === exported ? (row.position ?? undefined) : undefined;
    },
    write: async ({ next, patch }) => {
      const at = [space(), epoch ?? null];
      const save = 'UPDATE syncline_export_position SET tables = ?3, position = ?4 WHERE space = ?1 AND epoch = ?2';
      const results = await db.batch([
        ...patch.flatMap((op) => statementsOf(db, at, tables, op)),
        db.prepare(save).bind(...at, exported, next),
      ]);
      if (results.at(-1)?.meta.changes !== 1)
        throw new Error("Another export claimed this space's D1 position, so this chunk wrote nothing: export a space with one d1Exporter");
    },
  };
}
