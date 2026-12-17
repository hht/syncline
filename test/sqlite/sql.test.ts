import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { among, doubleQuoted, literal, normalized, quote, quoteAll, sizedBy, tryIndex } from '../../src/sqlite/sql.ts';
import { valueChars } from '../../src/sqlite/storage.ts';
import { Device } from '../support/test-device.ts';
import { pulled } from '../support/test-schema.ts';
import { cloudStorage, deviceStorage } from '../support/test-storage.ts';

// SQL identifier quoting escapes double quotes, and string literals escape single quotes.
// Table and column names are restricted to alphanumeric and underscore, while index names may contain quotes.

const note = sqliteTable('note', { id: text().primaryKey(), quoted: text() }, (table) => [index('by"it\'s').on(table.quoted)]);
const plain = sqliteTable('note', { id: text().primaryKey() });

test('escapes double and single quotes in index names during batch pull landing and drops indexes when retiring columns', async () => {
  const cloud = cloudStorage(`CREATE TABLE note (id TEXT PRIMARY KEY, quoted TEXT)`);
  const space = new Space(cloud, [note]);
  // Batched landing applies when changes exceed 500.
  space.mutate((tx) => {
    for (let index = 0; index < 600; index += 1) tx.insert(note, { id: `n${index}`, quoted: `item ${index}` });
  });
  const storage = deviceStorage(`CREATE TABLE note (id TEXT PRIMARY KEY, quoted TEXT)`, `CREATE INDEX "by""it's" ON note (quoted)`);
  const device = new Device(storage, [note]);
  await device.private.receive(pulled(space, device));
  expect(storage.sql.exec(`SELECT count(*) AS n FROM note WHERE quoted LIKE 'item%'`).toArray()[0]?.n).toBe(600);
  new Device(storage, [plain], { retired: ['note.quoted'] });
  expect(storage.sql.exec('SELECT * FROM note LIMIT 1').toArray()[0]).not.toHaveProperty('quoted');
});

// SQLite runs an index's filter per row, refusing there what a compiled query takes.
test('tryIndex throws what SQLite throws running a filter in an index on a row of nulls, and leaves storage and the enclosing transaction as they were', () => {
  const storage = cloudStorage('CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  storage.sql.exec("INSERT INTO project VALUES ('p1', 'a')");
  const run = (where: string) => () => tryIndex(storage, 'project', ['id'], where);
  // Durable Object SQL limits LIKE and GLOB patterns to 50 bytes.
  const pattern = (bytes: number) => `'${'a'.repeat(bytes)}'`;
  for (const [where, error] of [
    ["date('now') > '2000'", 'non-deterministic use of date() in an index'],
    ['unixepoch() > 0', 'non-deterministic use of unixepoch() in an index'],
    ['status > CURRENT_TIMESTAMP', 'non-deterministic functions prohibited in partial index WHERE clauses'],
    ['random() > 0', 'non-deterministic functions prohibited in partial index WHERE clauses'],
    [`status LIKE ${pattern(51)}`, 'LIKE or GLOB pattern too complex'],
    [`status GLOB ${pattern(51)}`, 'LIKE or GLOB pattern too complex'],
    ['nope = 1', 'no such column: nope'],
  ] as const)
    expect(run(where), where).toThrow(error);
  const schema = () => storage.sql.exec('SELECT type, name, sql FROM sqlite_schema ORDER BY name').toArray();
  const before = schema();
  storage.transactionSync(() => {
    storage.sql.exec("INSERT INTO project VALUES ('p2', 'b')");
    for (const where of [`status LIKE ${pattern(50)}`, "date(status) > '2000'", "status = 'a'"]) expect(run(where), where).not.toThrow();
    expect(run("date('now') > '2000'")).toThrow();
  });
  // Unchecked: a part of the filter the row of nulls skips.
  expect(run("status = 'a' AND date('now') > '2000'")).not.toThrow();
  expect(schema()).toEqual(before);
  expect(storage.sql.exec('SELECT id FROM project ORDER BY id').toArray()).toEqual([{ id: 'p1' }, { id: 'p2' }]);
});

// Every other query running a filter reads the table under its own name, so a filter may name its columns through it. The table steps
// aside for the check, past what reads it: references, indexes, views, and triggers.
test('tryIndex takes a filter naming columns through their table, and leaves storage as it was, whatever reads the table', () => {
  const storage = cloudStorage(
    'CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT NOT NULL)',
    'CREATE TABLE task (id TEXT PRIMARY KEY, project TEXT REFERENCES project (id))',
  );
  storage.sql.exec(`
    CREATE INDEX open ON project (id) WHERE project.status = 'open';
    CREATE VIEW statuses AS SELECT project.status FROM project;
    CREATE TRIGGER touched AFTER UPDATE ON project BEGIN UPDATE task SET project = new.id WHERE project = old.id; END;
    INSERT INTO project VALUES ('p1', 'open');
    INSERT INTO task VALUES ('t1', 'p1');
  `);
  const state = () =>
    ['SELECT * FROM sqlite_schema ORDER BY name', 'SELECT * FROM project', 'SELECT * FROM task'].map((sql) =>
      storage.sql.exec(sql).toArray(),
    );
  const before = state();
  for (const where of ["project.status = 'a'", `"project"."status" = 'a'`, "main.project.status = 'a'"])
    expect(() => tryIndex(storage, 'project', ['id'], where), where).not.toThrow();
  expect(() => tryIndex(storage, 'project', ['id'], "project.status = 'a' OR date('now') > '2000'")).toThrow(
    'non-deterministic use of date() in an index',
  );
  expect(state()).toEqual(before);
});

test('among batches each row once, in order, each batch within valueChars characters unless one longer value, ending only where the next value would cross it', () => {
  // Lengths near the cap and its half, so batches end at it, one under, and one past.
  const chars = fc.oneof(
    fc.nat(10),
    fc.integer({ min: valueChars / 2 - 8, max: valueChars / 2 + 8 }),
    fc.integer({ min: valueChars - 8, max: valueChars + 8 }),
  );
  const rows = fc
    .array(fc.tuple(chars, fc.nat(9)), { maxLength: 6 })
    .map((sizes) => sizes.map(([length, n]) => ({ a: 'x'.repeat(length), n })));
  // Each value ["x…",n] is 6 characters past its x's: two values and their comma reach the cap at 499,987 x's and pass it by one at 499,988.
  const pair = (first: number, second: number) => [first, second].map((length) => ({ a: 'x'.repeat(length), n: 1 }));
  const examples = [[], [{ a: 'x'.repeat(valueChars + 1), n: 1 }], pair(249_993, 249_994), pair(249_994, 249_994)].map(
    (rows) => [rows] as [typeof rows],
  );
  fc.assert(
    fc.property(rows, (rows) => {
      const batches = among(['a', 'n'], rows).map(([, values]) => (JSON.parse(values) as unknown[]).map((value) => JSON.stringify(value)));
      expect(batches.flat().map((value) => JSON.parse(value))).toEqual(rows.map(({ a, n }) => [a, n]));
      for (const [index, batch] of batches.entries()) {
        const span = batch.join(',').length;
        expect(batch.length).toBeGreaterThan(0);
        if (batch.length > 1) expect(span).toBeLessThanOrEqual(valueChars);
        const next = batches[index + 1]?.[0];
        if (next !== undefined) expect(span + 1 + next.length).toBeGreaterThan(valueChars);
      }
    }),
    { examples, numRuns: 100 },
  );
});

const value = fc.oneof(fc.string(), fc.integer(), fc.double({ noNaN: true }), fc.constant(null), fc.uint8Array({ maxLength: 8 }));

test('sizedBy gives what the chain of additions of octet_length gives, for 1 to 100 columns, and runs on 100 within a depth of 100', () => {
  const chain = (names: string[]) => names.map((name) => `ifnull(octet_length(${quote(name)}), 0)`).join(' + ');
  // Device SQLite keeps the default expression depth of 1,000, where the chain of 100 additions runs.
  const reference = deviceStorage();
  fc.assert(
    fc.property(fc.array(value, { minLength: 1, maxLength: 100 }), (values) => {
      const names = values.map((_, index) => `c${index}`);
      reference.sql.exec('DROP TABLE IF EXISTS t');
      reference.sql.exec(`CREATE TABLE t (${quoteAll(names)})`);
      reference.sql.exec(`INSERT INTO t VALUES (${names.map(() => '?').join(', ')})`, ...values);
      const [found] = reference.sql.exec(`SELECT ${sizedBy(names)} AS balanced, ${chain(names)} AS chained FROM t`).toArray();
      expect(found?.balanced).toBe(found?.chained);
    }),
    { numRuns: 100 },
  );
  const names = Array.from({ length: 100 }, (_, index) => `c${index}`);
  const cloud = cloudStorage(`CREATE TABLE t (${quoteAll(names)}, PRIMARY KEY (c0))`);
  cloud.sql.exec(`INSERT INTO t VALUES (${names.map(() => "'xy'").join(', ')})`);
  expect(cloud.sql.exec(`SELECT ${sizedBy(names)} AS bytes FROM t`).toArray()).toEqual([{ bytes: 200 }]);
  expect(() => sizedBy([])).toThrow('sizedBy needs a column');
});

test('doubleQuoted gives back a quoted name unless a dot follows it or a string literal or comment holds it', () => {
  fc.assert(
    fc.property(fc.string(), (name) => {
      expect(doubleQuoted(`${quote(name)} = 1 OR x.y IS NULL`)).toEqual([name]);
      expect(doubleQuoted(`${quote(name)} \n. x = 1`)).toEqual([]);
      expect(doubleQuoted(`x = ${literal(name)}`)).toEqual([]);
      expect(doubleQuoted(`x = 1 /* ${quote(name).replaceAll('*/', '')} */`)).toEqual([]);
      expect(doubleQuoted(`x = 1 -- ${quote(name).replaceAll('\n', '')}`)).toEqual([]);
    }),
  );
  // SQLite reads a no-break space as part of a name, so a name before it and a dot is no qualifier.
  expect(doubleQuoted('"a"\u00a0.x')).toEqual(['a']);
  // SQLite skips a comment or a byte order mark there and reads a qualifier, which doubleQuoted does not see through: refused, never missed.
  expect(doubleQuoted('"a"/* c */.x')).toEqual(['a']);
  expect(doubleQuoted('"a"\ufeff.x')).toEqual(['a']);
});

// A filter whose normalized text stays the same is not rescanned, so text SQLite reads differently must normalize differently.
test('normalized reads comments and quoted identifiers as SQLite does: what a comment hides or ends changes the text, the comment itself does not', () => {
  const same = (a: string, b: string) => expect(normalized(a)).toBe(normalized(b));
  const differ = (a: string, b: string) => expect(normalized(a)).not.toBe(normalized(b));
  differ("status = 'a' -- it's\nOR status = 'B'", "status = 'a' -- it's\nOR status = 'b'");
  differ("status = 'a' /* it's */ OR status = 'B'", "status = 'a' /* it's */ OR status = 'b'");
  differ("\"it's\" = 'A'", "\"it's\" = 'a'");
  differ("status = 'a' -- note\nOR status = 'b'", "status = 'a' -- note OR status = 'b'");
  same("status = 'a' -- note\nOR status = 'b'", "status = 'a' -- other\nOR status = 'b'");
  same('status = 1 /* a */ OR id = 2', 'STATUS = 1 OR id = 2');
  // A quoted name keeps its whitespace, so names differing only there are different names.
  differ('"a  b" = 1', '"a b" = 1');
  differ('`a\tb` = 1', '`a b` = 1');
  differ('[a\n b] = 1', '[a b] = 1');
  // SQLite counts every character past ASCII as part of a name, the space-like ones too, so those never collapse or trim.
  differ('a\u00a0b = 1', 'a b = 1');
  differ('a\u3000b = 1', 'a b = 1');
  differ('x = a\u00a0', 'x = a');
  // SQLite reads a byte order mark as a space only where a token starts; kept everywhere, an edit to one rescans rather than misses rows.
  differ('\ufeffx = 1', 'x = 1');
  // SQLite folds ASCII case only, so names differing past ASCII are different names.
  differ('Äx = 1', 'äx = 1');
  differ('\u212Aind = 1', 'kind = 1');
  // The text of a filter without comments stays as stored before, so a deploy rescans nothing.
  expect(normalized("  Status\n\t=  'Draft  It''s'  OR \"Id\" = 'X' ")).toBe("status = 'Draft  It''s' or \"id\" = 'X'");
  fc.assert(
    fc.property(fc.stringMatching(/^[ \t\n\f\r\u00a0'"`[\]\-/*aB=]*$/), (text) => {
      expect(normalized(normalized(text))).toBe(normalized(text));
    }),
  );
  // Names SQLite matches as different, differing past ASCII case, stay different.
  const name = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\f', '\r', '\u00a0', '"', 'a', 'A', 'é', 'É') });
  fc.assert(
    fc.property(name, name, (a, b) => {
      fc.pre(a.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) !== b.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
      expect(normalized(`${quote(a)} = 1`)).not.toBe(normalized(`${quote(b)} = 1`));
    }),
  );
});
