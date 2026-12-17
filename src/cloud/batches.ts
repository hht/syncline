import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Op } from '../protocol/messages.ts';
import { utf8Bytes } from '../protocol/size.ts';
import { quote, quoteAll, whereKey } from '../sqlite/sql.ts';
import type { Query, Scan } from '../sqlite/storage.ts';
import { inRange, type Key, keyColumns, keyOf } from '../tables/keys.ts';
import { type Buckets, bucketsAs, type Lane } from './buckets.ts';
import { batchRows, readBytes } from './limits.ts';

/**
 * Reads bounded batches by row count and byte size on the cloud (for pulls, catch-up, and notices,
 * where tables can be large and a single row can approach individual value limits): reads each row once, sizing it from its values,
 * stepping until the batch reaches its byte budget, keeping only one batch in memory at a time; reads synced tables sequentially
 * by primary key (one lane per bucket in shared spaces), returning dispatched columns and current row values.
 * What this module should not know: who receives the rows or how chunks are split.
 */

/**
 * Steps on while the rows taken total less than `budget` by `size`, by default the byte size in a row's first column: so a row is taken
 * when the rows before it total less than the budget, and always the first. A new function per read, as it sums what it has seen.
 * Laws: through a Scan over rows of sizes s1, s2, ..., it takes the first k rows, k the least index with s1 + ... + sk at least the
 * budget, or every row when none reaches it.
 */
export function under(budget: number, size = (row: unknown[]) => Number(row[0])) {
  let total = 0;
  return (row: unknown[]) => {
    total += size(row);
    return total < budget;
  };
}

/**
 * Returns the bytes a row's values take as octet_length counts them: UTF-8 bytes of text, bytes of a blob, and the characters of a
 * number's text, which SQLite and JavaScript may write differently (`1e+21` and `1.0e+21`), close enough for a read budget.
 */
export function rowSize(row: unknown[]) {
  let bytes = 0;
  for (const value of row)
    if (typeof value === 'string') bytes += utf8Bytes(value);
    else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) bytes += value.byteLength;
    else if (value !== null) bytes += String(value).length;
  return bytes;
}

/**
 * Primary-key range for scanning a table sequentially: `names` lists the columns read, `where` filters rows (using this table's columns), `params` supplies bindings, `after` is the exclusive lower bound primary key, and
 * `until` is the inclusive upper bound primary key.
 */
type Range = {
  table: string;
  key: string[];
  names: string[];
  where: string;
  params: readonly unknown[];
  after?: Record<string, unknown> | undefined;
  until?: Record<string, unknown> | undefined;
  fixed?: ReadonlyMap<string, unknown> | undefined;
};

/**
 * Reads a table sequentially by primary key in batches: at most `size` rows and approximately `bytes` per batch (see {@link under}),
 * each read in one statement, continuing after the last primary key of the previous batch so only one batch remains in memory at a
 * time; `read` counts the rows each statement stepped (see {@link Scan}), whose values SQLite loads, overflow pages included, the row
 * stepped past the last one taken too. All pull scans go through this.
 */
function* rowBatches(scan: Scan, { table, key, names, where, params, after, until, fixed }: Range, size: number, bytes: number) {
  // Sizes rows from their values, as a size column next to them would not fit a table of 100 columns, the most a table holds.
  // @see https://developers.cloudflare.com/durable-objects/platform/limits/
  const select = `SELECT ${quoteAll(names)} FROM ${quote(table)}`;
  for (let from = after; ; ) {
    const bounds = inRange(key.map(quote), { key, after: from, until, fixed });
    const sql = `${select} WHERE (${where}) AND ${bounds.where} ORDER BY ${quoteAll(key)} LIMIT ?`;
    const { rows, read } = scan(sql, [...params, ...bounds.bindings, size], under(bytes, rowSize));
    if (rows.length === 0) return;
    const batch = rows.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])));
    yield { batch, read };
    from = batch.at(-1);
  }
}

/** Query requirements for reading a synced table: column names, projected columns (SELECT list), and primary key column names. */
type TableRead = { names: string[]; columns: string; key: string[] };

/** Single lane covering the whole table (private spaces). */
export const wholeTable: Lane = { where: '1', bindings: [] };

/**
 * Query helper for reading synced tables: reads rows along a lane in batches by primary key and fetches current row values, ordered by table name.
 */
export class TableReads {
  readonly #query: Query;
  readonly #scan: Scan;
  readonly #tables: Map<string, TableRead>;

  constructor(query: Query, scan: Scan, tables: SQLiteTable[]) {
    this.#query = query;
    this.#scan = scan;
    this.#tables = new Map(
      tables.map((table) => {
        const { name, columns } = getTableConfig(table);
        const names = columns.map((column) => column.name);
        return [name, { names, columns: quoteAll(names), key: keyColumns(table) }];
      }),
    );
  }

  /** Synced tables with their primary key columns, sorted by table name (matching reader scan order). */
  order() {
    return [...this.#tables.keys()].sort().map((table) => ({ table, key: (this.#tables.get(table) as TableRead).key }));
  }

  /** Primary key columns for the table, or undefined if not a synced table. */
  key(table: string) {
    return this.#tables.get(table)?.key;
  }

  /** Reads rows of a synced table after primary key `after` (up to `until`) along a lane in batches by primary key; reports rows read per batch. */
  *rows(table: string, after: Key | undefined, until?: Key, { where, bindings, fixed }: Lane = wholeTable) {
    const { names, key } = this.#tables.get(table) as TableRead;
    const range = { table, key, names, where, params: bindings, after, until, fixed };
    for (const { batch, read } of rowBatches(this.#scan, range, batchRows, readBytes))
      yield { rows: batch.map((row) => ({ key: keyOf(key, row) as Key, row })), read };
  }

  /** Returns the current row op: `put` if present and visible (in one of the subscribed buckets for shared spaces), otherwise `del`. */
  current(table: string, key: Key, visible?: { buckets: Buckets; subscribed: ReadonlySet<string> }): Op {
    const { columns } = this.#tables.get(table) as TableRead;
    const membership = visible ? `, ${visible.buckets.membership(table)} AS ${quote(bucketsAs)}` : '';
    const where = whereKey(Object.keys(key));
    const [found] = this.#query(`SELECT ${columns}${membership} FROM ${quote(table)} WHERE ${where}`, ...Object.values(key));
    if (!found || (visible && !visible.buckets.visible(found[bucketsAs], visible.subscribed))) return { op: 'del', table, key };
    const { [bucketsAs]: _, ...row } = found;
    return { op: 'put', table, key, row };
  }
}
