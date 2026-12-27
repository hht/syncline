import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

// The tables of a random space and the bucket rules it is deployed with, buckets numbered as the Lean definition of a pull has them.

export const names = ['a', 'b', 'c'];
export const size = 6;
export const tables = names.map((name) => sqliteTable(name, { id: text().primaryKey(), n: text().notNull(), b: text().notNull() }));

/** Per rule set, the values of b whose rows each bucket of a table holds: none where the rule leaves the table out. */
const ruleSets = [
  [
    { a: '13', b: '13', c: '13' },
    { a: '23', b: '23' },
    { a: '12', c: '123' },
  ],
  [
    { a: '1', b: '13', c: '13' },
    { a: '23', b: '23', c: '2' },
    { a: '3', b: '12' },
  ],
] as const;
export const rulesOf = (set: number) =>
  Object.fromEntries(
    (ruleSets[set] ?? []).map((rule, bucket) => [
      String(bucket),
      Object.fromEntries(
        Object.entries(rule).map(([table, values]) => [table, { where: `b IN (${[...values].map((v) => `'${v}'`).join()})` }]),
      ),
    ]),
  );
export const heldBy = (set: number, bucket: number, table: string) =>
  (ruleSets[set]?.[bucket] as Record<string, string> | undefined)?.[table] ?? '';
export const idOf = (bucket: number) => JSON.stringify([String(bucket)]);
export const bucketOf = (id: string) => Number((JSON.parse(id) as string[])[0]);
