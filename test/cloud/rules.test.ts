import { real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';

// Which bucket rules a shared space accepts: their shape, names, bucket columns, and filters reading only their own row.

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });
const doc = sqliteTable('doc', { id: text().primaryKey(), project_id: text() });

test('rejects real/float bucket columns when constructing rules (real string representations vary across SQLite versions and mismatch subscription formats)', () => {
  const scored = sqliteTable('scored', { id: text().primaryKey(), score: real() });
  expect(() => new Buckets([scored], { r: { scored: { by: ['score'] } } })).toThrow('bucket columns must be integer or text');
});

test('rejects rules without a name or tables, with bucket columns differing across tables, or naming a bucket column twice', () => {
  expect(() => new Buckets([project], { '': { project: {} } })).toThrow('Bucket rule name must not be empty');
  for (const name of ['a\u0000b', 'a\uD800b'])
    expect(() => new Buckets([project], { [name]: { project: {} } })).toThrow('without a NUL or a lone surrogate');
  expect(() => new Buckets([project], { empty: {} })).toThrow('Bucket rule "empty" contains no tables');
  expect(() => new Buckets([project, doc], { org: { project: {}, doc: { by: ['project_id'] } } })).toThrow(
    'table "doc" has (text) while other tables have (none)',
  );
  expect(() => new Buckets([project, doc], { org: { doc: { by: ['project_id'] }, project: {} } })).toThrow(
    'table "project" has (none) while other tables have (text)',
  );
  // A bucket of such a rule would need its parameters to agree
  const twice = { org: { doc: { by: ['project_id', 'project_id'] } } };
  expect(() => new Buckets([project, doc], twice)).toThrow('Bucket rule "org" names a bucket column of "doc" twice');
});

test('rejects rules that are not a record of rules, a rule that is not a record of tables, and a table that is not a record of where and by', () => {
  for (const rules of [null, 'org', 7])
    expect(() => new Buckets([project], rules as never)).toThrow('rules must be a record of bucket rules');
  expect(() => new Buckets([project], { org: null as never })).toThrow('Bucket rule "org" must be a record of tables');
  const member = (value: unknown) => () => new Buckets([project], { org: { project: value as never } });
  expect(member(null)).toThrow('Bucket rule "org" table "project" must be a record holding where and by');
  expect(member({ where: "status = 'a'", filter: 'x', wher: 'y' })).toThrow(
    'Bucket rule "org" table "project" holds filter, wher: only where and by are allowed',
  );
  for (const where of ['', ' \n', 'status = 1\u0000', 'a\uD800b', 7, null])
    expect(member({ where })).toThrow('Bucket rule "org" table "project" where must be SQL text without a NUL or a lone surrogate');
  for (const by of ['status', [7], ['status', 7], null])
    expect(member({ by })).toThrow('Bucket rule "org" table "project" by must be an array of column names');
});

// Quoted text cannot reference another table; a subquery written without spaces still does, a quoted name or literal touching its select.
test('a filter may hold the word select inside literals and quoted names, and is refused with a subquery, also one whose select touches quoted text', () => {
  for (const where of [
    "status = 'select'",
    "status = 'it''s select'",
    '"select" = 1',
    '"a""select" = 1',
    '`select` = 1',
    '[select] = 1',
    'a$select = 1',
    'äin = 1',
  ])
    expect(() => new Buckets([project], { org: { project: { where } } })).not.toThrow();
  for (const where of [
    'status IN (select status FROM doc)',
    "status = (SELECT'published')",
    'status = (select"status"FROM doc)',
    "status = (select'a'from doc)",
    'status IN (select[status]from doc)',
    'status IN (select`status`from doc)',
  ])
    expect(() => new Buckets([project], { org: { project: { where } } })).toThrow('contains a subquery');
});
