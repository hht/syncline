import { customType, foreignKey, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Cloud table definitions: which tables are STRICT, the defaults SQL holds exactly, which foreign keys need an index of their own, and
// what an existing table refuses to change.

const typed = (type: string) => customType<{ data: string }>({ dataType: () => type })();
const strictOf = (storage: ReturnType<typeof cloudStorage>, table: string) =>
  storage.sql.exec(`SELECT strict FROM pragma_table_list WHERE name = '${table}'`).toArray()[0]?.strict;

// @see https://sqlite.org/stricttables.html
test('a cloud table is STRICT when every column has a type STRICT tables allow, and not otherwise', () => {
  for (const type of ['int', 'integer', 'real', 'text', 'blob', 'any']) {
    const storage = cloudStorage();
    defineTables(storage, [sqliteTable('audit', { id: text().primaryKey(), value: typed(type) })], []);
    expect([type, strictOf(storage, 'audit')]).toEqual([type, 1]);
  }
  const storage = cloudStorage();
  defineTables(storage, [sqliteTable('audit', { id: text().primaryKey(), value: typed('numeric') })], []);
  expect(strictOf(storage, 'audit')).toBe(0);
  // A synced real column is stored as REAL.
  defineTables(storage, [sqliteTable('measure', { id: text().primaryKey(), weight: real() })]);
  expect(strictOf(storage, 'measure')).toBe(1);
});

test('a bigint default is stored as the integer it is, beyond the range a number holds exactly', () => {
  const wide = customType<{ data: bigint }>({ dataType: () => 'any', toDriver: (value) => value })();
  const storage = cloudStorage();
  defineTables(storage, [sqliteTable('audit', { id: text().primaryKey(), value: wide.default(2n ** 53n + 1n) })], []);
  storage.sql.exec("INSERT INTO audit (id) VALUES ('a')");
  expect(storage.sql.exec('SELECT typeof(value) AS type, CAST(value AS TEXT) AS value FROM audit').toArray()).toEqual([
    { type: 'integer', value: '9007199254740993' },
  ]);
});

test('a foreign key gets an index unless its columns lead the primary key, in order', () => {
  const parent = sqliteTable('parent', { owner: text(), tag: text() }, (table) => [primaryKey({ columns: [table.owner, table.tag] })]);
  const child = sqliteTable('child', { owner: text(), position: integer(), tag: text() }, (table) => [
    primaryKey({ columns: [table.owner, table.position] }),
    // Shares only the key's first column.
    foreignKey({ columns: [table.owner, table.tag], foreignColumns: [parent.owner, parent.tag] }),
    // Leads the key, but in another order.
    foreignKey({ columns: [table.position, table.owner], foreignColumns: [parent.owner, parent.tag] }),
    // Leads the key in order: the key's own index serves it.
    foreignKey({ columns: [table.owner, table.position], foreignColumns: [parent.owner, parent.tag] }),
  ]);
  const storage = cloudStorage();
  defineTables(storage, [parent, child], []);
  const indexes = storage.sql.exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").toArray();
  expect(indexes).toEqual([{ name: 'child.owner.tag' }, { name: 'child.position.owner' }]);
});

test('an existing table refuses another key order, another type for a cloud-only column, and a non-null column defaulting to null', () => {
  const storage = cloudStorage();
  const pair = (first: 'left' | 'right') =>
    sqliteTable('pair', { left: text(), right: text() }, (table) => [
      primaryKey({ columns: first === 'left' ? [table.left, table.right] : [table.right, table.left] }),
    ]);
  defineTables(storage, [pair('left')], []);
  expect(() => defineTables(storage, [pair('right')], [])).toThrow(
    'Primary key changed on table pair (database has left, right, schema declares right, left)',
  );
  defineTables(storage, [sqliteTable('audit', { id: text().primaryKey(), amount: typed('numeric') })], []);
  expect(() => defineTables(storage, [sqliteTable('audit', { id: text().primaryKey(), amount: typed('blob') })], [])).toThrow(
    'Table audit.amount type mismatch (numeric vs blob): cannot change type',
  );
  const withRank = sqliteTable('audit', {
    id: text().primaryKey(),
    amount: typed('numeric'),
    rank: integer()
      .notNull()
      .default(null as never),
  });
  expect(() => defineTables(storage, [withRank], [])).toThrow('Column audit.rank is NOT NULL without a static default value');
});

test('a cloud-only table named with the prefix of internal tables, in any case, is refused as a synced one is', () => {
  for (const name of ['_syncline_audit', '_Syncline_audit', '_SYNCLINE_commit']) {
    expect(() => defineTables(cloudStorage(), [sqliteTable(name, { id: text().primaryKey() })], [])).toThrow(
      `Table name ${name}: names starting with _syncline_, in any case, are reserved for internal tables`,
    );
  }
  defineTables(cloudStorage(), [sqliteTable('syncline_audit', { id: text().primaryKey() })], []);
});

// Devices compare keys byte for byte, as Syncline creates their tables: a cloud key comparing otherwise would hold as one row what devices
// hold as several, so devices could keep rows the cloud no longer has. @see https://sqlite.org/datatype3.html#collation
test('an existing synced table whose key compares other than byte for byte is refused, in either form of key, and a cloud-only one is not', () => {
  const tag = sqliteTable('tag', { id: text().primaryKey(), label: text() });
  const pair = sqliteTable('pair', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
  for (const [schema, table, column, collation] of [
    ['CREATE TABLE tag (id TEXT COLLATE NOCASE PRIMARY KEY, label TEXT)', tag, 'tag.id', 'NOCASE'],
    ['CREATE TABLE tag (id TEXT, label TEXT, PRIMARY KEY (id COLLATE RTRIM))', tag, 'tag.id', 'RTRIM'],
    ['CREATE TABLE pair (a TEXT, b TEXT COLLATE NOCASE, PRIMARY KEY (a, b))', pair, 'pair.b', 'NOCASE'],
  ] as const) {
    for (const rowid of [false, true]) {
      const storage = cloudStorage();
      storage.sql.exec(rowid ? schema : `${schema} WITHOUT ROWID`);
      expect(() => defineTables(storage, [table], [table])).toThrow(
        `Key column ${column} of a synced table compares by ${collation}: devices compare keys byte for byte, so declare it in a new table without COLLATE`,
      );
      defineTables(storage, [table], []);
    }
  }
  // The key index can compare byte for byte while the column, which every other comparison follows, does not.
  for (const collation of ['NOCASE', 'RTRIM']) {
    const storage = cloudStorage();
    storage.sql.exec(`CREATE TABLE tag (id TEXT COLLATE ${collation}, label TEXT, PRIMARY KEY (id COLLATE BINARY)) WITHOUT ROWID`);
    expect(() => defineTables(storage, [tag], [tag])).toThrow(
      'Key column tag.id of a synced table is declared with a COLLATE other than BINARY: devices compare keys byte for byte, so declare it in a new table without COLLATE',
    );
  }
  const binary = cloudStorage('CREATE TABLE tag (id TEXT COLLATE BINARY PRIMARY KEY, label TEXT COLLATE NOCASE)');
  defineTables(binary, [tag], [tag]);
  const rowid = sqliteTable('counted', { id: integer().primaryKey() });
  const counted = cloudStorage();
  counted.sql.exec('CREATE TABLE counted (id INTEGER PRIMARY KEY)');
  defineTables(counted, [rowid], [rowid]);
});

// `PRAGMA table_info` leaves generated columns out, so a declared column that the existing table holds as one was added again and refused
// as a duplicate column name. Syncline uses declared columns only, so an undeclared one stays. @see https://sqlite.org/gencol.html
test('an existing table refuses a declared column it holds as a generated one, ignoring case, synced or cloud-only, and keeps an undeclared one', () => {
  const tag = sqliteTable('tag', { id: text().primaryKey(), label: text() });
  for (const [column, kind] of [
    ['label', 'VIRTUAL'],
    ['label', 'STORED'],
    ['Label', 'VIRTUAL'],
  ] as const)
    for (const synced of [[tag], []]) {
      const storage = cloudStorage(`CREATE TABLE tag (id TEXT PRIMARY KEY, ${column} TEXT AS (upper(id)) ${kind})`);
      expect(() => defineTables(storage, [tag], synced)).toThrow(
        `Column tag.label is a generated column in the existing table, which Syncline adds as a stored one: drop it from the table, or declare the table without it`,
      );
      // Dropping it, the recovery the message gives, adds the declared column as a stored one.
      storage.sql.exec(`ALTER TABLE tag DROP COLUMN ${column}`);
      defineTables(storage, [tag], synced);
      storage.sql.exec("INSERT INTO tag (id, label) VALUES ('t1', 'lab')");
      expect(storage.sql.exec('SELECT label FROM tag').toArray()).toEqual([{ label: 'lab' }]);
    }
  for (const kind of ['VIRTUAL', 'STORED']) {
    const storage = cloudStorage(`CREATE TABLE tag (id TEXT PRIMARY KEY, label TEXT, initial TEXT AS (substr(label, 1, 1)) ${kind})`);
    defineTables(storage, [tag], [tag]);
  }
});
