import { sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  check,
  customType,
  foreignKey,
  index,
  primaryKey,
  type SQLiteTable,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { deviceDefinitions } from '../../src/tables/device-definitions.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Syncline creates synced and local-only columns with their storage type alone, cloud-only columns with their type, and no table with a
// check or a uniqueness other than the primary key's, so whatever else a declaration holds would silently not hold.
// @see https://sqlite.org/lang_createtable.html#column_definitions

/** Throws `message` wherever the table is declared: synced or local-only on a device, synced or cloud-only in the cloud. */
function refused(table: SQLiteTable, message: string) {
  expect(() => new Device(deviceStorage(), [table])).toThrow(message);
  expect(() => new Device(deviceStorage(), [], { localOnly: [table] })).toThrow(message);
  expect(() => defineTables(cloudStorage(), [table])).toThrow(message);
  expect(() => defineTables(cloudStorage(), [table], [])).toThrow(message);
}

test('rejects a column type declaring more than a type wherever the table is declared, accepting a type name of several words', () => {
  const typed = (type: string) => customType<{ data: string }>({ dataType: () => type })();
  for (const type of [
    'text collate nocase',
    'TEXT COLLATE BINARY',
    'text check (length(note) < 9)',
    "text default 'x'",
    'integer not null',
    'text unique',
    'text references other (id)',
    'integer generated always as (1)',
    'text constraint named check (1)',
    ' text',
    'text ',
    '"text"',
    'text /* c */',
    'text -- c',
    'text, extra integer',
    'character always',
  ])
    refused(
      sqliteTable('memo', { id: text().primaryKey(), note: typed(type) }),
      `Column memo.note is ${type}: Syncline creates the column with its type alone`,
    );
  // A cloud-only column is created with its type, which the next start compares with the type SQLite stored.
  for (const type of ['unsigned big int', 'unsigned  big int', 'varchar(20)', 'varchar( 20, -2.5 )', 'double precision', 'nvarchar']) {
    const table = sqliteTable('memo', { id: text().primaryKey(), note: typed(type) });
    new Device(deviceStorage(), [table]).close();
    defineTables(cloudStorage(), [table]);
    const storage = cloudStorage();
    defineTables(storage, [table], []);
    defineTables(storage, [table], []);
  }
});

test('rejects a generated column, a check, and a unique column, constraint, or index wherever the table is declared', () => {
  const columns = () => ({ id: text().primaryKey(), a: text(), b: text() });
  refused(
    sqliteTable('memo', { ...columns(), c: text().generatedAlwaysAs(sql`a || b`) }),
    'Column memo.c is generated: Syncline creates it as a plain column, so compute its value in your writes or queries',
  );
  refused(
    sqliteTable('memo', columns(), (table) => [check('short', sql`length(${table.a}) < 9`)]),
    'Table memo declares check short: Syncline creates tables without checks',
  );
  const uniqueness = 'unique: Syncline creates tables with only the primary key unique';
  refused(sqliteTable('memo', { ...columns(), c: text().unique() }), `Table memo declares (c) ${uniqueness}`);
  refused(
    sqliteTable('memo', columns(), (table) => [unique().on(table.a, table.b)]),
    `Table memo declares (a, b) ${uniqueness}`,
  );
  refused(
    sqliteTable('memo', columns(), (table) => [uniqueIndex('memo_a').on(table.a)]),
    `Table memo declares (a) ${uniqueness}`,
  );
  refused(
    sqliteTable('memo', columns(), (table) => [uniqueIndex('memo_a').on(sql`lower(${table.a})`)]),
    `Table memo declares (an expression) ${uniqueness}`,
  );
  const indexed = sqliteTable('memo', columns(), (table) => [index('memo_a').on(table.a)]);
  new Device(deviceStorage(), [indexed]).close();
  defineTables(cloudStorage(), [indexed]);
});

// The key's own columns declared unique again, in any order, are unique as the key, whose index keeps them so.
test("accepts a uniqueness of exactly the key's columns, creating no index for it, and rejects any other on a composite key", () => {
  const uniqueness = 'unique: Syncline creates tables with only the primary key unique';
  const paired = () => ({ a: text(), b: text(), c: text() });
  for (const [table, columns] of [
    [sqliteTable('memo', paired(), (table) => [primaryKey({ columns: [table.a, table.b] }), unique().on(table.a)]), 'a'],
    [
      sqliteTable('memo', paired(), (table) => [primaryKey({ columns: [table.a, table.b] }), unique().on(table.a, table.b, table.c)]),
      'a, b, c',
    ],
    [
      sqliteTable('memo', paired(), (table) => [primaryKey({ columns: [table.a, table.b] }), uniqueIndex('aa').on(table.a, table.a)]),
      'a, a',
    ],
  ] as const)
    refused(table, `Table memo declares (${columns}) ${uniqueness}`);
  const keyedTwice = sqliteTable('memo', { a: text(), b: text() }, (table) => [
    primaryKey({ columns: [table.a, table.b] }),
    uniqueIndex('ab').on(table.b, table.a),
  ]);
  for (const keyed of [
    sqliteTable('memo', { id: text().primaryKey().unique(), a: text() }),
    sqliteTable('memo', { id: text().unique(), a: text() }, (table) => [primaryKey({ columns: [table.id] })]),
    sqliteTable('memo', { id: text().primaryKey(), a: text() }, (table) => [unique().on(table.id)]),
    keyedTwice,
  ]) {
    new Device(deviceStorage(), [keyed]).close();
    defineTables(cloudStorage(), [keyed]);
  }
  const partial = sqliteTable('memo', { id: text().primaryKey() }, (table) => [uniqueIndex('p').on(table.id).where(sql`id > 'a'`)]);
  expect(() => new Device(deviceStorage(), [partial])).toThrow('Table memo index p has a WHERE clause, which is not supported');
  // The key's own index keeps them unique already, so a device creates no other.
  const storage = deviceStorage();
  storage.define(deviceDefinitions([keyedTwice]));
  expect(storage.sql.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'ab'").toArray()).toEqual([]);
});

// A deleted synced row deletes the synced rows referencing it, and a changed key deletes the row it was, on both ends: any other action a
// synced table declared would not hold. Local-only and cloud-only tables carry out no action at all.
test('rejects a synced foreign key declaring an action other than cascade, accepting cascade and none, and any in other tables', () => {
  const declared = (actions: Record<string, string>) =>
    sqliteTable('memo', { id: text().primaryKey(), up: text().references((): AnySQLiteColumn => memo.id, actions) });
  for (const [action, value] of [
    ['onDelete', 'set null'],
    ['onDelete', 'restrict'],
    ['onDelete', 'no action'],
    ['onUpdate', 'set default'],
  ] as const) {
    const table = declared({ [action]: value });
    const message = `Foreign key memo.up declares ${action} ${value}: Syncline deletes the synced rows referencing a deleted row or a changed key`;
    expect(() => new Device(deviceStorage(), [table])).toThrow(message);
    expect(() => defineTables(cloudStorage(), [table])).toThrow(message);
    new Device(deviceStorage(), [], { localOnly: [table] }).close();
    defineTables(cloudStorage(), [table], []);
  }
  const built = sqliteTable('memo', { id: text().primaryKey(), up: text() }, (table) => [
    foreignKey({ columns: [table.up], foreignColumns: [table.id] }).onDelete('set null'),
  ]);
  expect(() => defineTables(cloudStorage(), [built])).toThrow('Foreign key memo.up declares onDelete set null');
  for (const table of [declared({}), declared({ onDelete: 'cascade', onUpdate: 'cascade' })]) {
    new Device(deviceStorage(), [table]).close();
    defineTables(cloudStorage(), [table]);
  }
});

const memo = sqliteTable('memo', { id: text().primaryKey() });

// A server update or upsert sets every $onUpdate column, so a key column taking one would change the key a write records as its own.
test('rejects a synced key column taking $onUpdate, on devices and in the cloud, and accepts one in a local-only table', () => {
  const table = sqliteTable('memo', {
    id: text()
      .primaryKey()
      .$onUpdate(() => 'next'),
    a: text(),
  });
  const message = 'Key column memo.id takes $onUpdate: a synced key identifies its row, so it cannot change on update';
  expect(() => new Device(deviceStorage(), [table])).toThrow(message);
  expect(() => defineTables(cloudStorage(), [table])).toThrow(message);
  new Device(deviceStorage(), [], { localOnly: [table] }).close();
});
