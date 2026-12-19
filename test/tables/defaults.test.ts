import { sql } from 'drizzle-orm';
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

test('a null default is no default for every column type, and a SQL default is refused by name when a column is added', () => {
  // Mapped as values, null would become 0 for a boolean, the text null for JSON, and fail for a timestamp.
  const table = sqliteTable('e', {
    id: text().primaryKey(),
    flag: integer({ mode: 'boolean' }).default(null as never),
    meta: text({ mode: 'json' }).default(null as never),
    at: integer({ mode: 'timestamp' }).default(null as never),
  });
  const device = deviceStorage();
  device.define(deviceDefinitions([table]));
  const cloud = cloudStorage();
  defineTables(cloud, [table]);
  for (const storage of [device, cloud]) {
    storage.sql.exec("INSERT INTO e (id) VALUES ('a')");
    expect(storage.sql.exec('SELECT flag, meta, at FROM e').toArray()).toEqual([{ flag: null, meta: null, at: null }]);
  }
  // A non-null column added to an existing table needs a value for the rows it holds.
  const existing = cloudStorage('CREATE TABLE e (id TEXT PRIMARY KEY)');
  const nullDefault = sqliteTable('e', {
    id: text().primaryKey(),
    at: integer({ mode: 'timestamp' })
      .notNull()
      .default(null as never),
  });
  expect(() => defineTables(existing, [nullDefault], [])).toThrow('Column e.at is NOT NULL without a static default value');
  const sqlDefault = sqliteTable('e', {
    id: text().primaryKey(),
    at: integer({ mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  });
  expect(() => defineTables(existing, [sqlDefault], [])).toThrow('Default value for column at is a SQL expression');
});
