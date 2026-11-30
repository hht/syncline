import { blob, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { deviceDefinitions } from '../../src/tables/device-definitions.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Column defaults written into table definitions: only values SQL reads back as written.

const open = () => {
  const storage = deviceStorage();
  return { define: (tables: Parameters<typeof deviceDefinitions>[0]) => storage.define(deviceDefinitions(tables)) };
};

test('a default SQL cannot hold as written throws when tables are defined, and a binary default is stored as a blob', () => {
  const withDefault = (value: ReturnType<typeof real> | ReturnType<typeof text> | ReturnType<typeof integer>) =>
    sqliteTable('e', { id: text().primaryKey(), value });
  // Written as words, they would read as a string, or not parse.
  for (const value of [
    real().default(Number.NaN),
    real().default(Number.POSITIVE_INFINITY),
    real().default(Number.NEGATIVE_INFINITY),
    integer({ mode: 'timestamp' }).default(new Date(Number.NaN)),
  ]) {
    expect(() => open().define([withDefault(value)])).toThrow('must be a finite number');
    expect(() => defineTables(cloudStorage(), [withDefault(value)])).toThrow('must be a finite number');
  }
  // A NUL ends the statement's text; a lone surrogate cannot be stored and read back.
  for (const value of [text().default('a\u0000b'), text().default('a\uD800b')]) {
    expect(() => open().define([withDefault(value)])).toThrow('NUL or a lone surrogate');
    expect(() => defineTables(cloudStorage(), [withDefault(value)])).toThrow('NUL or a lone surrogate');
  }
  // Only a cloud-only table holds a blob.
  const storage = cloudStorage();
  defineTables(storage, [sqliteTable('e', { id: text().primaryKey(), value: blob({ mode: 'buffer' }).default(Buffer.from([1, 2])) })], []);
  storage.sql.exec("INSERT INTO e (id) VALUES ('a')");
  expect(storage.sql.exec('SELECT hex(value) AS value FROM e').toArray()).toEqual([{ value: '0102' }]);
});
