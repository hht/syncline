import { createHash } from 'node:crypto';
import { type AnySQLiteColumn, integer, primaryKey, type SQLiteTable, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets, boundBuckets, subscriptionHash } from '../../src/cloud/buckets.ts';
import type { BucketRules } from '../../src/cloud/rules.ts';
import { Space } from '../../src/cloud/space.ts';
import type { Poke } from '../../src/protocol/messages.ts';
import { queryOf } from '../../src/sqlite/storage.ts';
import { subscribed } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Bucket rules and subscriptions: bucket columns allow only integer and text; token subscriptions are validated against rules, canonicalized, and bounded by byte limit.

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });
const doc = sqliteTable('doc', { id: text().primaryKey(), project_id: text() });
const schema = [
  'CREATE TABLE project (id TEXT PRIMARY KEY, status TEXT NOT NULL)',
  'CREATE TABLE doc (id TEXT PRIMARY KEY, project_id TEXT)',
];

// Cloudflare runs at most 100 KB of SQL in a statement, so every statement reading a row's buckets must fit with the most rules accepted.
test('the most rules a table takes read, write, count, and pull its rows on Cloudflare limits, and one more is refused', () => {
  const rules = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`r${n}`, { project: {} }]));
  // A bounded search: code that took any number of rules fails at the bound instead of searching forever.
  let most = 0;
  for (let step = 4096; step >= 1; step /= 2) if (accepts(rules(most + step))) most += step;
  expect(most).toBeGreaterThan(2000);
  expect(() => new Buckets([project], rules(most + 1))).toThrow(/Bucket rules covering project take \d+ bytes of SQL, beyond the \d+/);
  // SQL taking exactly the bytes a statement leaves the rules is taken, a byte more refused: a character more in a name is a byte more.
  const padded = (pad: number) => ({ ...rules(most - 1), [`r${'x'.repeat(pad)}`]: { project: {} } });
  const [, bytes = '', room = ''] = /take (\d+) bytes of SQL, beyond the (\d+)/.exec(refusal(padded(1000))) ?? [];
  const exact = 1000 - (Number(bytes) - Number(room));
  expect([accepts(padded(exact)), accepts(padded(exact + 1))]).toEqual([true, false]);
  const space = new Space(cloudStorage(...schema), [project, doc], { shared: { buckets: rules(most) } });
  const who = subscribed([`r${most - 1}`]);
  const full = space.pullShared({ cookie: null }, who) as Poke;
  const resume = { cookie: full.cookie, ...(full.landed === undefined ? {} : { landed: full.landed }) };
  space.mutate((tx) => tx.insert(project, { id: 'p', status: 'draft' }));
  space.mutate((tx) => tx.update(project, { id: 'p', status: 'published' }));
  expect(space.pullShared(resume, who)).toMatchObject({
    patch: [{ op: 'put', table: 'project', row: { id: 'p', status: 'published' } }],
  });
  while (space.bucketRows?.step());
  space.mutate((tx) => tx.delete(project, { id: 'p' }));
  expect(space.pullShared(resume, who)).toMatchObject({ patch: [{ op: 'del', table: 'project' }] });
});

/** The message Buckets refuses the rules with, or '' when it takes them. */
const refusal = (rules: BucketRules, tables: SQLiteTable[] = [project]) => {
  try {
    new Buckets(tables, rules);
    return '';
  } catch (error) {
    return (error as Error).message;
  }
};
const accepts = (rules: BucketRules) => refusal(rules) === '';

test('the most rules a table keyed by many columns takes still write, count, and pull its rows on Cloudflare limits', () => {
  // Statements finding and counting rows name each key column up to three times; 56 columns of two characters are about the most a key
  // takes within the 512 bytes of JSON a cursor carries.
  const names = Array.from({ length: 56 }, (_, n) => String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26)));
  const columns = Object.fromEntries(names.map((name) => [name, text().notNull()]));
  const wide = sqliteTable('wide', { ...columns, note: text() }, (table) => [
    primaryKey({
      columns: names.map((name) => (table as unknown as Record<string, AnySQLiteColumn>)[name] as AnySQLiteColumn) as [AnySQLiteColumn],
    }),
  ]);
  const rules = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`r${n}`, { wide: {} }]));
  let most = 0;
  for (let step = 4096; step >= 1; step /= 2) if (refusal(rules(most + step), [wide]) === '') most += step;
  const quoted = names.map((name) => `"${name}"`);
  const create = `CREATE TABLE wide (${quoted.map((name) => `${name} TEXT NOT NULL`).join(', ')}, note TEXT, PRIMARY KEY (${quoted.join(', ')}))`;
  const space = new Space(cloudStorage(create), [wide], { shared: { buckets: rules(most) } });
  const who = subscribed([`r${most - 1}`]);
  const full = space.pullShared({ cookie: null }, who) as Poke;
  const resume = { cookie: full.cookie, ...(full.landed === undefined ? {} : { landed: full.landed }) };
  const key = Object.fromEntries(names.map((name) => [name, 'k']));
  space.mutate((tx) => tx.insert(wide, { ...key, note: 'first' }));
  space.mutate((tx) => tx.update(wide, { ...key, note: 'changed' }));
  expect(space.pullShared(resume, who)).toMatchObject({ patch: [{ op: 'put', table: 'wide', row: { ...key, note: 'changed' } }] });
  while (space.bucketRows?.step());
  space.mutate((tx) => tx.delete(wide, key));
  expect(space.pullShared(resume, who)).toMatchObject({ patch: [{ op: 'del', table: 'wide' }] });
});

// An index for a rule covering a whole table would repeat the primary key and bill one more row per insert.
test('a rule gets an index only when it has a filter or bucket columns: its bucket columns, then the primary key, partial on its filter', () => {
  const buckets = new Buckets([project, doc], {
    all: { project: {} },
    public: { project: { where: "status = 'published'" } },
    org: { doc: { by: ['project_id'] } },
  });
  const indexed = (table: string) => buckets.indexes(table).map(({ columns, where }) => [columns, where]);
  expect(indexed('project')).toEqual([[['id'], "status = 'published'"]]);
  expect(indexed('doc')).toEqual([[['project_id', 'id'], undefined]]);
});

// The primary key already orders a bucket's rows when the bucket columns lead it; another index would only bill a row per insert.
// Key columns take the order primaryKey() lists them in, as the SQL it maps to does, whatever order the table declares its columns in.
test('a rule whose bucket columns lead the primary key gets an index only when it has a filter', () => {
  const member = sqliteTable('member', { id: text(), team: text(), org: text() }, (table) => [
    primaryKey({ columns: [table.org, table.team, table.id] }),
  ]);
  const buckets = new Buckets([member], {
    org: { member: { by: ['org'] } },
    team: { member: { by: ['org', 'team'] } },
    swapped: { member: { by: ['team', 'org'] } },
    open: { member: { by: ['org'], where: "id <> ''" } },
    other: { member: { by: ['team'] } },
  });
  expect(buckets.indexes('member').map(({ columns, where }) => [columns, where])).toEqual([
    [['org', 'team', 'id'], "id <> ''"],
    [['team', 'org', 'id'], undefined],
  ]);
});

test('rejects subscriptions violating rules (a bucket that is not [rule, ...params], unknown rule, mismatched parameter count/type, a bucket or the JSON exceeding its size limit); sorts and deduplicates valid buckets', () => {
  const buckets = new Buckets([project, doc], { org: { doc: { by: ['project_id'] } } });
  for (const bucket of ['org', [], [7, 'a']])
    expect(() => buckets.subscribe([bucket])).toThrow('Subscription bucket must be [ruleName, ...params]');
  expect(() => buckets.subscribe([['nobody']])).toThrow('Unknown bucket rule');
  expect(() => new Buckets([project], { everyone: { project: {} } }).subscribe([['everyone', 1]])).toThrow(
    'Invalid parameters in subscription bucket ["everyone",1]: none',
  );
  expect(() => buckets.subscribe([['org', 7]])).toThrow('Invalid parameters in subscription bucket');
  expect(() => buckets.subscribe([['org']])).toThrow('Invalid parameters in subscription bucket');
  // No stored value holds a lone surrogate.
  expect(() => buckets.subscribe([['org', 'a\uD800b']])).toThrow('Invalid parameters in subscription bucket');
  expect(() => buckets.subscribe([['org', 'x'.repeat(300)]])).toThrow('exceeds 256 bytes');
  expect(() => buckets.subscribe(Array.from({ length: 40 }, (_, n) => ['org', `${n}`.padEnd(200, 'x')]))).toThrow('exceeds 8192 bytes');
  expect(
    buckets.subscribe([
      ['org', 'b'],
      ['org', 'a'],
      ['org', 'b'],
    ]),
  ).toEqual(['["org","a"]', '["org","b"]']);
});

// Messages list every bucket column type, so an integrator can see which column differs.
test('a rule or subscription bucket with several bucket columns names their types in order', () => {
  const task = sqliteTable('task', { id: text().primaryKey(), team: text(), rank: integer() });
  expect(() => new Buckets([doc, task], { two: { doc: { by: ['id', 'project_id'] }, task: { by: ['team', 'rank'] } } })).toThrow(
    'table "task" has (text, integer) while other tables have (text, text)',
  );
  const buckets = new Buckets([task], { two: { task: { by: ['team', 'rank'] } } });
  expect(() => buckets.subscribe([['two', 'a']])).toThrow('Invalid parameters in subscription bucket ["two","a"]: text, integer');
});

test('subscribe refuses buckets that are not an array, text included, and shows at most 100 characters of an oversized bucket', () => {
  const buckets = new Buckets([doc], { org: { doc: { by: ['project_id'] } } });
  for (const value of ['org', '', null])
    expect(() => buckets.subscribe(value as never)).toThrow('Subscription buckets must be an array of [ruleName, ...params]');
  expect(() => buckets.subscribe([['org', 'x'.repeat(300)]])).toThrow(
    new Error(`Subscription bucket exceeds 256 bytes: ["org","${'x'.repeat(92)}`),
  );
});

test('a write leaving a row in an oversized bucket is refused, showing at most 100 characters of the bucket', () => {
  expect(() => boundBuckets('doc', ['["org","a"]', `["org","${'x'.repeat(300)}"]`])).toThrow(
    new Error(`Bucket for a row in doc exceeds 256 bytes: ["org","${'x'.repeat(92)}.`),
  );
});

// A changed definition rescans the table for every device, so text that means the same must give the same definition.
test('a table definition lowercases and collapses whitespace outside literals, keeps literals as written, and lists rules by name', () => {
  const definition = (where: string) => new Buckets([project], { org: { project: { where } } }).definitionOf('project');
  expect(definition("  Status\n\t=  'Draft  It''s'  OR STATUS = 'X' ")).toBe(
    JSON.stringify([['org', "status = 'Draft  It''s' or status = 'X'", []]]),
  );
  const forward = new Buckets([project], { a: { project: {} }, b: { project: { where: 'status = 1' } }, c: { project: {} } });
  const backward = new Buckets([project], { c: { project: {} }, b: { project: { where: 'status = 1' } }, a: { project: {} } });
  expect(backward.definitionOf('project')).toBe(forward.definitionOf('project'));
  expect(forward.definitionOf('project')).toBe(
    JSON.stringify([
      ['a', null, []],
      ['b', 'status = 1', []],
      ['c', null, []],
    ]),
  );
});

// A commit item gains its post-write buckets after its segment is sized, so the reserve must cover the longest buckets a write can add.
test('the reserve covers one JSON-escaped bucket per covering rule: its name alone, or 256 bytes when it has bucket columns', () => {
  const buckets = new Buckets([project, doc], { all: { project: {} }, org: { project: { by: ['status'] } } });
  // Per bucket: every byte escaped, two quotes, and a comma; then the brackets.
  expect(buckets.reserve).toBe(2 * '["all"]'.length + 3 + (2 * 256 + 3) + 2);
  const entry = ['project', { id: 'p1' }];
  const longest = `["org","${'\\"'.repeat(123)}"]`;
  expect(longest).toHaveLength(256);
  expect(JSON.stringify([...entry, ['["all"]', longest]]).length - JSON.stringify(entry).length).toBeLessThanOrEqual(buckets.reserve);
});

test('check verifies filters of the one table it is given, reporting the SQLite error as the cause', () => {
  const buckets = new Buckets([project, doc], { org: { project: { where: "status = 'a'" }, doc: { where: 'nope = 1' } } });
  const query = queryOf(cloudStorage(...schema));
  expect(() => buckets.check(query, 'project')).not.toThrow();
  expect(() => buckets.check(query, 'doc')).toThrow(
    expect.objectContaining({
      message: expect.stringMatching(/^Bucket rule "org" filter on "doc" fails in SQLite: .*no such column: nope/),
      cause: expect.objectContaining({ message: expect.stringMatching(/no such column: nope/) }),
    }),
  );
});

// Durable Object SQL reads a double-quoted word naming no column as text, until a column of that name is added: the filter then reads
// the column under the same text, which neither rescans nor rebuilds its partial index. So double quotes may hold only column names.
test('check refuses a double-quoted word naming no column of its table, matching names ignoring ASCII case only, and takes stored columns', () => {
  const query = queryOf(cloudStorage(...schema));
  // Columns of a cloud table, which the rules do not declare.
  query('ALTER TABLE "project" ADD COLUMN "Hidden" TEXT');
  query('ALTER TABLE "project" ADD COLUMN "kind" TEXT');
  const check = (where: string) => () => new Buckets([project, doc], { r: { project: { where } } }).check(query, 'project');
  for (const [where, word] of [
    ['status = "Active"', 'Active'],
    [`status = "it's"`, "it's"],
    ['status = "a""b"', 'a"b'],
    ['status = ""', ''],
    ['"STATUS" = "Status "', 'Status '],
    // SQLite folds ASCII case only, not the Kelvin sign.
    ['kind = "\u212Aind"', '\u212Aind'],
    ['status = "İd"', 'İd'],
    // A table name reads as text unless it qualifies a column.
    ['status = "project"', 'project'],
    // The query sizing rows names its result bytes, which a filter would read there and as text elsewhere.
    ['"bytes" > 0', 'bytes'],
    // Function, collation, and type names name no column either.
    ['status = \'a\' COLLATE "nocase"', 'nocase'],
    ['"lower"(status) = \'a\'', 'lower'],
  ] as const)
    expect(check(where)).toThrow(
      `Bucket rule "r" filter on "project" holds ${JSON.stringify(word)} in double quotes, which hold only column names and qualifiers: write text in single quotes, and a function, collation, or type name without quotes`,
    );
  for (const where of [
    `"STATUS" = 'a'`,
    `project.status = 'a'`,
    `"project".status = 'a'`,
    `"PROJECT" . "status" = 'a'`,
    '"hidden" IS NULL',
    '"Kind" IS NULL',
    `status = '"Active"'`,
    `status = 'a' -- "Active"\n`,
    `status = 'a' /* "Active" */`,
  ])
    expect(check(where)).not.toThrow();
});

// Membership, lanes, and checks write a filter inside parentheses with more conditions after it, which a comment at its end must not hide.
test('a filter ending in a line comment without a newline reads as written in checks, membership, and lanes', () => {
  const query = queryOf(cloudStorage(...schema));
  query("INSERT INTO project VALUES ('p1', 'a'), ('p2', 'b')");
  const buckets = new Buckets([project], { r: { project: { where: "status = 'a' -- note", by: ['id'] } } });
  buckets.check(query);
  const ids = query(`SELECT ${buckets.membership('project')} AS buckets FROM project ORDER BY id`).map((row) => buckets.idsOf(row.buckets));
  expect(ids).toEqual([['["r","p1"]'], []]);
  const [lane] = buckets.lanes('project', ['["r","p1"]']);
  expect(query(`SELECT id FROM project WHERE (${lane?.where}) AND 1`, ...(lane?.bindings ?? []))).toEqual([{ id: 'p1' }]);
  // A block comment left open runs to the end of whatever follows it, so SQLite refuses it there.
  expect(() => new Buckets([project], { r: { project: { where: "status = 'a' /* note" } } }).check(query)).toThrow(
    /^Bucket rule "r" filter on "project" fails in SQLite: .*incomplete input/,
  );
});

// SQLite takes at most 127 arguments per function, so membership nests rules 32 to an inner array.
test('membership evaluates every rule of a table in more than one group, each bucket once', () => {
  const names = Array.from({ length: 33 }, (_, n) => `r${n}`);
  const buckets = new Buckets([project], Object.fromEntries(names.map((name) => [name, { project: {} }])));
  const storage = cloudStorage(...schema);
  storage.sql.exec("INSERT INTO project VALUES ('p1', 'a')");
  const [row] = storage.sql.exec(`SELECT ${buckets.membership('project')} AS buckets FROM project`).toArray();
  expect(buckets.idsOf(row?.buckets).sort()).toEqual(names.map((name) => `["${name}"]`).sort());
});

test('lanes restricted to some buckets scan only those', () => {
  const buckets = new Buckets([doc], { org: { doc: { by: ['project_id'] } } });
  const lanes = buckets.lanes('doc', ['["org","a"]', '["org","b"]'], new Set(['["org","b"]']));
  expect(lanes).toEqual([{ bucket: '["org","b"]', where: '"project_id" = ?', bindings: ['b'], fixed: new Map([['project_id', 'b']]) }]);
});

// Upkeep keeps an index by name, so a changed filter or bucket columns must name a new index for the new definition to be built.
test('an index name is the table prefix, the rule name, and a fingerprint that changes with the filter and the bucket columns', () => {
  const name = (table: BucketRules[string][string]) => new Buckets([doc], { org: { doc: table } }).indexes('doc')[0]?.name;
  expect(name({ where: "id = 'a'" })).toMatch(/^_syncline_bucket\.doc\.org\.[0-9a-f]+$/);
  expect(name({ where: "id = 'a'" })).toBe(name({ where: "id = 'a'" }));
  // Read as the rule definition is, so an edit changing only spacing outside quotes or the case of SQL outside string literals builds nothing again
  expect(name({ where: "ID  =\n'a'" })).toBe(name({ where: "id = 'a'" }));
  expect(name({ where: "id = 'A'" })).not.toBe(name({ where: "id = 'a'" }));
  const names = [{ where: "id = 'a'" }, { where: "id = 'b'" }, { by: ['project_id'] }, { by: ['project_id'], where: "id = 'a'" }].map(name);
  expect(new Set(names).size).toBe(names.length);
});

test('a subscription hash is the hex SHA-256 digest of its JSON', async () => {
  const subscription = ['["org","a"]'];
  const expected = createHash('sha256').update(JSON.stringify(subscription)).digest('hex');
  // A byte below 16 shows whether each byte keeps its leading zero.
  expect(expected).toMatch(/^(?:..)*0./);
  expect(await subscriptionHash(subscription)).toBe(expected);
});
