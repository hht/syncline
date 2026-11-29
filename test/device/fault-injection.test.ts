import { expect, test } from 'vitest';
import { faultyRustStorage, rustStorage } from '../support/test-rust.ts';
import { injectedError, starvedPrefix } from '../support/test-storage.ts';

// The device database's injected faults, which the fault sweeps rely on to fail what they arm: each rule fails the statement it names
// and only that one.

test('a compile rule runs the statement compiling at its count out of memory, once', () => {
  const storage = rustStorage();
  expect(storage.database.inject('[{"compile":1}]')).toBe(false);
  expect(() => storage.sql.exec('SELECT 1')).toThrow(starvedPrefix);
  // The rule fired
  expect(storage.database.inject('[]')).toBe(false);
  expect(storage.sql.exec('SELECT 1 AS one').toArray()).toEqual([{ one: 1 }]);
});

test('an after rule counts reads and writes but neither savepoints nor the statements of triggers', () => {
  const storage = rustStorage(
    'CREATE TABLE t (id INTEGER PRIMARY KEY)',
    'CREATE TABLE log (id INTEGER)',
    'CREATE TRIGGER logged AFTER INSERT ON t BEGIN INSERT INTO log VALUES (new.id); END',
  );
  storage.database.inject('[{"after":2}]');
  storage.sql.exec('SAVEPOINT s');
  storage.sql.exec('INSERT INTO t VALUES (1)');
  storage.sql.exec('RELEASE s');
  expect(() => storage.sql.exec('SELECT 1')).toThrow(injectedError);
  expect(storage.database.inject('[]')).toBe(false);
  expect(storage.sql.exec('SELECT id FROM log').toArray()).toEqual([{ id: 1 }]);
});

test('an I/O rule fails the file I/O of the statement it matches, once', () => {
  const storage = faultyRustStorage('CREATE TABLE t (id INTEGER PRIMARY KEY)');
  storage.database.inject('[{"io":"INSERT"}]');
  expect(() => storage.sql.exec('INSERT INTO t VALUES (1)')).toThrow(/^Error code 10: /);
  expect(storage.database.inject('[]')).toBe(false);
  storage.sql.exec('INSERT INTO t VALUES (1)');
  expect(storage.sql.exec('SELECT id FROM t').toArray()).toEqual([{ id: 1 }]);
});
