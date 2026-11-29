import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import { cabinet, contents, doc, landedRequest, project, pullAll, rules, schema, subscribed, viewer } from '../support/test-cabinet.ts';
import { cloudStorage } from '../support/test-storage.ts';

// Shared space pulls across bucket rule deployments: a changed rule drops and rescans only its table, a respelled rule changes nothing,
// and a rule changed and rolled back while a device is offline still converges to a fresh full pull.

test('deployment updates bucket rules on a table: incremental pull resumes without reset, dropping only updated table and rescanning under new rules; whitespace/case differences ignored', () => {
  const { cloud, space, publish } = cabinet();
  publish('p1');
  publish('p2', 'draft');
  publish('p3');
  const last = pullAll(space, viewer, { cookie: null });
  const respelled = new Space(cloud, [project, doc], {
    shared: { buckets: { ...rules, public: { ...rules.public, project: { where: "STATUS   =  'published'" } } }, chunkRows: 3 },
  });
  expect(respelled.head()).toEqual(space.head());
  const changed = new Space(cloud, [project, doc], {
    shared: {
      buckets: { ...rules, public: { ...rules.public, project: { where: "status IN ('published', 'draft') AND id <> 'p1'" } } },
      chunkRows: 3,
    },
  });
  const pulled = pullAll(changed, viewer, landedRequest(last));
  expect(pulled.some((chunk) => 'reset' in chunk)).toBe(false);
  expect(pulled.flatMap((chunk) => ('patch' in chunk ? chunk.patch : []))).toEqual([
    { op: 'drop', table: 'project' },
    { op: 'put', table: 'project', key: { id: 'p2' }, row: { id: 'p2', status: 'draft' } },
    { op: 'put', table: 'project', key: { id: 'p3' }, row: { id: 'p3', status: 'published' } },
  ]);
});

test('deployment updates bucket rules and deletes row now hidden under new rules: incremental pull removes row via table drop rather than subscription filter', () => {
  const { cloud, space, publish } = cabinet();
  publish('p1');
  publish('p2');
  const before = pullAll(space, viewer, { cookie: null });
  const changed = new Space(cloud, [project, doc], {
    shared: { buckets: { ...rules, public: { ...rules.public, project: { where: "status = 'published' AND id <> 'p1'" } } }, chunkRows: 3 },
  });
  changed.mutate((tx) => tx.delete(project, { id: 'p1' }));
  const after = pullAll(changed, viewer, landedRequest(before));
  expect(contents(before)).toEqual(['doc/p1-d', 'doc/p2-d', 'project/p1', 'project/p2']);
  // Doc references project, deleted via cascade
  expect(contents([...before, ...after])).toEqual(['doc/p2-d', 'project/p2']);
});

test('bucket rules updated and rolled back while offline: device resuming from earliest cookie matches fresh full pull exactly without missing or extraneous rows', () => {
  const { cloud, space, publish } = cabinet();
  publish('p1');
  publish('p2', 'draft');
  const before = pullAll(space, viewer, { cookie: null });
  const hidden = { ...rules, public: { ...rules.public, project: { where: "status = 'draft'" } } };
  const changed = new Space(cloud, [project, doc], { shared: { buckets: hidden, chunkRows: 3 } });
  changed.mutate((tx) => {
    tx.insert(project, { id: 'p3', status: 'published' });
    tx.update(project, { id: 'p1', status: 'draft' });
  });
  const back = new Space(cloud, [project, doc], { shared: { buckets: rules, chunkRows: 3 } });
  const after = pullAll(back, viewer, landedRequest(before));
  expect(after.some((chunk) => 'reset' in chunk)).toBe(false);
  expect(contents([...before, ...after])).toEqual(contents(pullAll(back, viewer, { cookie: null })));
});

test('a filter reading another table is refused at start, however comments and quotes hide it, and one reading its own row is taken', () => {
  const start = (where: string) => () =>
    new Space(cloudStorage(...schema), [project, doc], { shared: { buckets: { r: { project: { where } } } } });
  for (const where of [
    "status = 'a' /*'*/ OR id IN (SELECT project_id FROM doc) /*'*/",
    "status = 'a' -- '\n OR id IN (SELECT project_id FROM doc)",
  ])
    expect(start(where)).toThrow('contains a subquery');
  // An unclosed comment runs to the end, so SQLite reads no subquery either and refuses the filter as incomplete.
  expect(start("status = 'a' /* unclosed ' OR id IN (SELECT project_id FROM doc)")).toThrow('fails in SQLite');
  for (const where of ['id IN doc', 'id IN "doc"', 'id in\n  [doc]', 'id IN `doc`'])
    expect(start(where)).toThrow('reads another table through IN');
  for (const where of [
    "status IN ('a', 'in doc')",
    "status = 'a' /* select from doc */",
    "status = 'a' -- IN doc\n",
    'id IN /* "list" */ (\'p\')',
    "id IN  ('p')",
  ])
    expect(start(where)).not.toThrow();
});

// The documented edge case: a filter failing on some rows only passes the start, since only reading every row would find them.
test('a filter failing on a row refuses writing it, and a stored row it fails on stops pulls of its buckets and writes to the row until the rule changes', () => {
  const cloud = cloudStorage(...schema);
  const open = (where?: string) =>
    new Space(cloud, [project, doc], { shared: { buckets: { r: { project: where === undefined ? {} : { where } } } } });
  const reader = subscribed(['r']);
  const json = open("json_extract(status, '$.a') = 1");
  expect(() => json.mutate((tx) => tx.insert(project, { id: 'p0', status: 'text' }))).toThrow('malformed JSON');
  json.mutate((tx) => tx.insert(project, { id: 'p1', status: '{"a":1}' }));
  open().mutate((tx) => tx.insert(project, { id: 'p2', status: 'text' }));
  const stuck = open("json_extract(status, '$.a') = 1");
  expect(() => pullAll(stuck, reader, { cookie: null })).toThrow('malformed JSON');
  expect(() => stuck.mutate((tx) => tx.update(project, { id: 'p2', status: '{}' }))).toThrow('malformed JSON');
  expect(() => stuck.mutate((tx) => tx.delete(project, { id: 'p2' }))).toThrow('malformed JSON');
  const guarded = open("json_valid(status) AND json_extract(status, '$.a') = 1");
  expect(contents(pullAll(guarded, reader, { cookie: null }))).toEqual(['project/p1']);
  // A delete cascading to such a row reads its buckets too.
  guarded.mutate((tx) => tx.insert(doc, { id: 'd1', project_id: 'p1', exposure: 'text' }));
  const children = new Space(cloud, [project, doc], {
    shared: { buckets: { r: { project: {}, doc: { where: "json_extract(exposure, '$.a') = 1" } } } },
  });
  expect(() => children.mutate((tx) => tx.delete(project, { id: 'p1' }))).toThrow('malformed JSON');
});

test('rules whose combined SQL nests deeper than Durable Object SQL allows are refused at start, not at the first write', () => {
  const where = (terms: number) => Array.from({ length: terms }, (_, n) => `status = 's${n}'`).join(' OR ');
  const start = (terms: number) =>
    new Space(cloudStorage(...schema), [project, doc], { shared: { buckets: { r: { project: { where: where(terms) } } } } });
  start(90).mutate((tx) => tx.insert(project, { id: 'p', status: 's1' }));
  expect(() => start(97)).toThrow(/^Bucket rules covering "project" fail in SQLite once combined: .*Expression tree is too large/);
});
