import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { expect, test } from 'vitest';
import { bindings, bound } from './support/test-bindings.ts';
import { sqliteWasmStorage } from './support/test-sqlite-wasm.ts';

// Official SQLite WASM used as Storage: bindings and result extraction follow SQLite semantics.

const sqlite3 = await sqlite3InitModule();
const opened = () => sqliteWasmStorage(sqlite3, new sqlite3.oo1.DB(':memory:'));

test('values are bound as Durable Object SQL binds them (test/cloudflare/values.workerd.test.ts)', () => {
  const { exec } = opened().sql;
  expect(bindings.map(([value]) => bound(exec, value))).toEqual(bindings.map(([, read]) => read));
});

test('integer values exceeding int64 (such as Number.MAX_VALUE) store as real without corruption', () => {
  const storage = opened();
  storage.sql.exec('CREATE TABLE t (n REAL)');
  storage.sql.exec('INSERT INTO t VALUES (?), (?)', Number.MAX_VALUE, 2 ** 70);
  expect(storage.sql.exec('SELECT n FROM t').toArray()).toEqual([{ n: Number.MAX_VALUE }, { n: 2 ** 70 }]);
});

test('cached SELECT * picks up added columns: results include new columns', () => {
  const storage = opened();
  storage.sql.exec('CREATE TABLE t (a TEXT)');
  storage.sql.exec("INSERT INTO t VALUES ('x')");
  expect(storage.sql.exec('SELECT * FROM t').toArray()).toEqual([{ a: 'x' }]);
  storage.sql.exec('ALTER TABLE t ADD COLUMN b TEXT');
  expect(storage.sql.exec('SELECT * FROM t').toArray()).toEqual([{ a: 'x', b: null }]);
});

test('a cursor steps its rows as they are read, one row ahead as Durable Object SQL does, and the same SQL run meanwhile runs on its own', () => {
  const storage = opened();
  storage.sql.exec('CREATE TABLE t (n INTEGER PRIMARY KEY)');
  storage.sql.exec('INSERT INTO t VALUES (1), (2), (3), (4)');
  const cursor = storage.sql.exec('SELECT n FROM t ORDER BY n');
  const rows = cursor.raw();
  // As in the Workers runtime: the first row is stepped as the statement runs, the second as the first is taken.
  expect(cursor.rowsRead).toBe(1);
  expect(rows.next()).toEqual({ value: [1] });
  expect(cursor.rowsRead).toBe(2);
  expect(storage.sql.exec('SELECT n FROM t ORDER BY n').toArray()).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
  expect(rows.next()).toEqual({ value: [2] });
  cursor.close();
  expect(rows.next()).toEqual({ done: true });
  expect(cursor.rowsRead).toBe(3);
  const whole = storage.sql.exec('SELECT n FROM t ORDER BY n');
  expect(whole.raw().toArray()).toEqual([[1], [2], [3], [4]]);
  expect(whole.rowsRead).toBe(4);
});
