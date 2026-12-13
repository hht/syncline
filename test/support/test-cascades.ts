import { foreignKey, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// Tables an integrator or the app created, whose referencing columns ignore case while keys compare byte for byte: parent A and a, and
// pair (A, B) and (a, b), each referenced by one row of single and of double.

export const parent = sqliteTable('parent', { id: text().primaryKey() });
export const pair = sqliteTable('pair', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
const single = sqliteTable('single', { id: text().primaryKey(), parent: text().references(() => parent.id) });
const double = sqliteTable('double', { id: text().primaryKey(), a: text(), b: text() }, (table) => [
  foreignKey({ columns: [table.a, table.b], foreignColumns: [pair.a, pair.b] }),
]);
export const tables = [parent, pair, single, double];

/** Creates the tables, with the indexes the cloud creates on referencing columns. */
export const schema = [
  'CREATE TABLE parent (id TEXT PRIMARY KEY)',
  'CREATE TABLE pair (a TEXT, b TEXT, PRIMARY KEY (a, b))',
  'CREATE TABLE single (id TEXT PRIMARY KEY, parent TEXT COLLATE NOCASE)',
  'CREATE INDEX single_parent ON single (parent)',
  'CREATE TABLE double (id TEXT PRIMARY KEY, a TEXT COLLATE NOCASE, b TEXT COLLATE NOCASE)',
  'CREATE INDEX double_ab ON double (a, b)',
];

export const rows = [
  "INSERT INTO parent (id) VALUES ('A'), ('a')",
  "INSERT INTO pair (a, b) VALUES ('A', 'B'), ('a', 'b')",
  "INSERT INTO single (id, parent) VALUES ('s1', 'A'), ('s2', 'a')",
  "INSERT INTO double (id, a, b) VALUES ('d1', 'A', 'B'), ('d2', 'a', 'b')",
];

/** Deletes parent A and pair (A, B) in one push. */
export const deletion = [
  {
    client: 'c',
    id: 1,
    changes: [
      { op: 'del' as const, table: 'parent', key: { id: 'A' } },
      { op: 'del' as const, table: 'pair', key: { a: 'A', b: 'B' } },
    ],
  },
];

/** The rows of single and double left, by id. */
export const left = (exec: (sql: string) => Record<string, unknown>[]) => ({
  single: exec('SELECT id FROM single ORDER BY id').map(({ id }) => id),
  double: exec('SELECT id FROM double ORDER BY id').map(({ id }) => id),
});
