import type { Exporter } from './exports.ts';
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
export declare function d1Exporter(db: D1Database, id: DurableObjectId, { tables }: {
    tables: Record<string, string>;
}): Exporter;
//# sourceMappingURL=d1.d.ts.map