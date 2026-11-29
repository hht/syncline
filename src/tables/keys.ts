import { getColumns } from 'drizzle-orm';
import { getTableConfig, type SQLiteColumn, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { Value } from '../protocol/messages.ts';
import { utf8Bytes } from '../protocol/size.ts';

/**
 * Primary key extraction, canonical serialization, size estimation, and SQL range comparisons.
 * Extracts primary key columns from Drizzle tables, normalizes key object ordering, and generates row-value range predicates.
 */

/** Primary key mapping column names to values. */
export type Key = Record<string, unknown>;

/**
 * Extracts primary key columns from a Drizzle table definition, `[field, column]`, in the order `primaryKey()` lists them, which Drizzle
 * keeps: a key ordered otherwise would leave the integrator's chosen leading column out of the key index.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/primary-keys.ts
 */
export function primaryKey(table: SQLiteTable): [string, SQLiteColumn][] {
  const fields = Object.entries(getColumns(table));
  const composite = getTableConfig(table).primaryKeys[0]?.columns;
  if (!composite) return fields.filter(([, column]) => column.primary);
  // Always found: primaryKey() takes columns of its own table
  return composite.map((column) => fields.find(([, own]) => own === column) as [string, SQLiteColumn]);
}

/** Returns primary key SQL column names in key order. */
export const keyColumns = (table: SQLiteTable) => primaryKey(table).map(([, column]) => column.name);

/** Extracts primary key columns from a row object. */
export const keyOf = (columns: readonly string[], row: Record<string, unknown>) =>
  Object.fromEntries(columns.map((column) => [column, row[column]])) as Record<string, Value>;

/**
 * Canonicalizes a primary key dictionary by sorting column keys alphabetically.
 * Ensures consistent serialization for commit logs, row IDs, and pagination positions.
 */
export const canonicalKey = (key: Record<string, unknown>) =>
  Object.fromEntries(
    Object.keys(key)
      .sort()
      .map((column) => [column, key[column]]),
  ) as Record<string, Value>;

/**
 * Builds a SQL WHERE predicate and parameter bindings matching primary keys within a range using SQLite row values.
 * `fixed` gives key columns every matching row holds at one value (a bucket's equality columns): a bound holding that value in such a
 * column, wherever it sits in the key, compares only the other columns, as they order the matching rows alike, and SQLite uses a row
 * value as an index range only when it starts at the first index column without an equality constraint.
 * @see https://sqlite.org/rowvalue.html
 * @see https://github.com/sqlite/sqlite/blob/version-3.50.4/src/where.c (whereRangeVectorLen: a row value's first element ranges over index column nEq)
 */
export function inRange(
  columns: readonly string[],
  {
    key,
    after,
    until,
    fixed,
  }: { key: readonly string[]; after?: Key | undefined; until?: Key | undefined; fixed?: ReadonlyMap<string, unknown> | undefined },
) {
  const where: string[] = [];
  const bindings: unknown[] = [];
  for (const [bound, operator] of [
    [after, '>'],
    [until, '<='],
  ] as const) {
    if (!bound) continue;
    const compared = key.flatMap((column, index) => (fixed?.has(column) && fixed.get(column) === bound[column] ? [] : [index]));
    // Every key column is fixed at the bound's value: the one row the range can hold equals the bound.
    if (compared.length === 0) {
      if (operator === '>') where.push('0');
      continue;
    }
    where.push(`(${compared.map((index) => columns[index]).join(', ')}) ${operator} (${compared.map(() => '?').join(', ')})`);
    bindings.push(...compared.map((index) => bound[key[index] as string]));
  }
  return { where: where.length === 0 ? '1' : where.join(' AND '), bindings };
}

/** Computes the UTF-8 byte length of a primary key serialized as JSON. */
export const keyBytesOf = (key: Record<string, unknown>) => utf8Bytes(JSON.stringify(key));

/** Computes a unique string identifier `[table, canonicalKey]` for deduplicating row operations in chunks and notifications. */
export const rowId = (table: string, key: Record<string, unknown>) => JSON.stringify([table, canonicalKey(key)]);

/** Removes all tracked row IDs for a table from the sent set when the table is dropped or rescanned. */
export function forgetTable(sent: Set<string>, table: string) {
  const prefix = `${JSON.stringify([table]).slice(0, -1)},`;
  for (const id of sent) if (id.startsWith(prefix)) sent.delete(id);
}
