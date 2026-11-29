import { blob, foreignKey, integer, primaryKey, type SQLiteTable, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { declare, retiredOf, SchemaMismatch, schemaFingerprint, tableList, tablesOf } from '../../src/tables/declaration.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { Device } from '../support/test-device.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// Device schema compatibility against cloud schema, as the device judges it: tables and columns used by the device must exist in cloud sync declarations with matching shapes; omissions are compatible; retired references require app upgrades.

const project = sqliteTable('project', { id: text().primaryKey() });
const workbook = sqliteTable('workbook', {
  id: text().primaryKey(),
  title: text().notNull(),
  runs: integer(),
  project: text().references(() => project.id),
});
const cloud = declare([project, workbook]);

/** How a device declaring `tables` judges the cloud schema above with `retired` names. */
const judge = (tables: SQLiteTable[], retired: string[] = []) =>
  new Device(deviceStorage(), tables).private.judge(JSON.stringify({ declaration: cloud, retired }));

test('describes Drizzle table shapes: types, nullability, primary keys, and foreign keys', () => {
  expect(cloud.workbook).toEqual({
    columns: { id: 'text!', title: 'text!', runs: 'integer', project: 'text' },
    key: ['id'],
    references: ['project>project.id'],
  });
});

test('describes composite foreign keys column by column, and foreign keys in one order whatever order they are declared in', () => {
  const pair = sqliteTable('pair', { a: text(), b: text() }, (table) => [primaryKey({ columns: [table.a, table.b] })]);
  const linkOf = (order: 'forward' | 'backward') =>
    sqliteTable('link', { id: text().primaryKey(), x: text(), y: text(), z: text() }, (table) => {
      const keys = [
        foreignKey({ columns: [table.x, table.y], foreignColumns: [pair.a, pair.b] }),
        foreignKey({ columns: [table.z], foreignColumns: [project.id] }),
      ];
      return order === 'forward' ? keys : keys.toReversed();
    });
  const [forward, backward] = [declare([pair, linkOf('forward')]), declare([pair, linkOf('backward')])];
  expect(forward.link?.references).toEqual(['x,y>pair.a,b', 'z>project.id']);
  expect(backward).toEqual(forward);
  expect(schemaFingerprint(backward)).toBe(schemaFingerprint(forward));
});

test('schema mismatches name every table and column involved and say what to do', () => {
  const names = ['tag', 'workbook.notes'];
  expect(new SchemaMismatch({ kind: 'retired', names }).message).toBe(
    'Schema references retired tables or columns (tag, workbook.notes); update the application',
  );
  expect(new SchemaMismatch({ kind: 'ahead', names }).message).toBe(
    'Schema references undeployed or mismatched tables or columns (tag, workbook.notes); wait for cloud deployment to complete',
  );
});

test('table options refuse anything but Drizzle SQLite tables, naming the shape they take', () => {
  expect(() => tablesOf([project], 'schema')).toThrow(new TypeError('schema must be a record of Drizzle SQLite tables'));
  expect(() => tableList({ project }, 'readOnly')).toThrow(new TypeError('readOnly must be an array of Drizzle SQLite tables'));
});

test('retired takes names only as strings: an array or object whose text reads as a name is refused', () => {
  const message = new TypeError('retired must be an array of table and column names ("table" or "table.column")');
  expect(retiredOf(['gone', 'project.old'])).toEqual(['gone', 'project.old']);
  for (const name of [['gone'], { toString: () => 'gone' }]) expect(() => retiredOf([name])).toThrow(message);
});

// Retiring drops: a table of Syncline, the Durable Object, or SQLite, or the device's _extra column, which holds what the cloud sends of
// columns the device does not declare.
test('retired refuses the reserved table prefixes and the _extra column, in any case, and takes names merely like them', () => {
  for (const name of [
    '_syncline_commit',
    '_SYNCLINE_COMMIT',
    '_syncline_client.lmid',
    '_cf_KV',
    'sqlite_stat1',
    'note._extra',
    'note._EXTRA',
  ])
    expect(() => retiredOf([name]), name).toThrow(`retired name ${name}: tables starting with _syncline_, _cf_, or sqlite_`);
  expect(retiredOf(['_cfg', 'syncline_x', 'note._extras', 'note.extra'])).toEqual(['_cfg', 'syncline_x', 'note._extras', 'note.extra']);
});

test('a declaration breaking several rules is refused for the first in declaration order', () => {
  const table = sqliteTable('file', { id: text().primaryKey(), content: blob(), _extra: text() });
  expect(() => new Device(deviceStorage(), [table])).toThrow('file.content is BLOB');
  expect(() => defineTables(cloudStorage(), [table])).toThrow('file.content is BLOB');
});

test('treats device schemas with subsets of cloud tables and columns as compatible, as well as identical schemas', () => {
  expect(
    judge([
      project,
      sqliteTable('workbook', { id: text().primaryKey(), title: text().notNull(), project: text().references(() => project.id) }),
    ]),
  ).toBeUndefined();
  expect(judge([project, workbook])).toBeUndefined();
  expect(judge([project])).toBeUndefined();
});

test('marks schemas ahead when device defines undeployed tables/columns, mismatched types/keys, or nullable columns declared non-null on cloud', () => {
  const device = [
    project,
    sqliteTable('workbook', { id: text().primaryKey(), title: text(), runs: text(), notes: text(), project: text() }),
    sqliteTable('tag', { id: text().primaryKey() }),
  ];
  expect(judge(device)).toEqual({
    kind: 'ahead',
    names: ['tag', 'workbook', 'workbook.notes', 'workbook.runs', 'workbook.title'],
  });
  const rekeyed = sqliteTable('workbook', {
    id: text().notNull(),
    title: text().primaryKey(),
    project: text().references(() => project.id),
  });
  expect(judge([project, rekeyed])).toEqual({ kind: 'ahead', names: ['workbook'] });
});

test('rejects a cloud schema body that does not parse, quoting its start', () => {
  const device = new Device(deviceStorage(), [project]);
  expect(() => device.private.judge(`<html>${'x'.repeat(300)}`)).toThrow(/^invalid cloud schema declaration format: <html>x{194}$/);
});

test('treats device columns declared non-null when nullable on cloud as compatible because device never writes null', () => {
  expect(judge([sqliteTable('workbook', { id: text().primaryKey(), title: text().notNull(), runs: integer().notNull() })])).toBeUndefined();
});

test('marks schemas retired when referencing retired tables or columns, prioritizing retired over ahead', () => {
  const device = [
    project,
    sqliteTable('workbook', { id: text().primaryKey(), title: text().notNull(), notes: text(), sets: integer() }),
    sqliteTable('tag', { id: text().primaryKey() }),
  ];
  // workbook.sets is undeployed (ahead), yet retired names are reported first
  expect(judge(device, ['workbook.notes', 'tag'])).toEqual({ kind: 'retired', names: ['tag', 'workbook.notes'] });
});

test('maintains compatibility when rolled back to an app omitting a column that remains in local SQLite with matching normalized type', () => {
  const titled = sqliteTable('note', { id: text().primaryKey(), title: text({ length: 40 }).notNull().default('') });
  const older = sqliteTable('note', { id: text().primaryKey() });
  const device = new Device(deviceStorage("CREATE TABLE note (id TEXT PRIMARY KEY, title TEXT DEFAULT '')"), [older]);
  expect(device.private.judge(JSON.stringify({ declaration: declare([titled]), retired: [] }))).toBeUndefined();
});
