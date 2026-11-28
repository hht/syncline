import { expect, test } from 'vitest';
import { parsePullBody, parsePullRequest, pullURL } from '../../src/protocol/pull-url.ts';

// Pull requests: shared space requests are encoded in the URL, private space requests in POST bodies, both validated at cloud boundaries.

test('parses private space pull bodies and rejects duplicate tables, non-objects, empty table names, or unrepresentable bounds in ranges', () => {
  const ranges = [{ table: 'set', after: { workbookId: 'w1', index: 0 } }, { table: 'workbook', until: { id: 'w4' } }, { table: 'gone' }];
  const request = {
    cookie: { version: 3, nonce: 7 },
    cursor: 'c',
    refetch: true as const,
    checksum: '',
    checksumRows: 10,
    ranges,
    clients: ['a.b', 'c'],
    earliest: { 'a.b': 2, c: 1 },
  };
  expect(parsePullBody(JSON.stringify(request))).toEqual(request);
  expect(parsePullBody(JSON.stringify({ cookie: null }))).toEqual({ cookie: null });
  for (const [bad, message] of [
    [[{ table: 'a' }, { table: 'a' }], 'Malformed Pull ranges: {"table":"a"}'],
    ['not array', 'Malformed Pull ranges: "not array"'],
    [[[]], 'Malformed Pull ranges: []'],
    [[{ after: { id: 'a' } }], 'Malformed Pull ranges: {"after":{"id":"a"}}'],
    [[{ table: 'a', after: { id: [1] } }], 'Malformed Key range: {"after":{"id":[1]}}'],
    [[{ table: 'a', until: { id: true } }], 'Malformed Key range: {"until":{"id":true}}'],
    [[{ table: '' }], 'Malformed Pull ranges: {"table":""}'],
  ] as const)
    expect(() => parsePullBody(JSON.stringify({ cookie: null, ranges: bad })), JSON.stringify(bad)).toThrow(message);
});

test('rejects unexpected properties, mismatched property types, or a body that is not an object in private space pull bodies', () => {
  for (const [body, message] of [
    [{}, 'Malformed Cookie: undefined'],
    [{ cookie: null, landed: 'x' }, 'Malformed Pull landed: "x"'],
    [{ cookie: '3.7' }, 'Malformed Cookie: "3.7"'],
    [{ cookie: { version: -1, nonce: 0 } }, 'Malformed Cookie: {"version":-1,"nonce":0}'],
    [{ cookie: null, cursor: 1 }, 'Malformed Pull cursor: 1'],
    [{ cookie: null, checksum: 1 }, 'Malformed Pull checksum: 1'],
    [{ cookie: null, clients: [1] }, 'Malformed Pull clients: [1]'],
    [{ cookie: null, clients: ['a', 1] }, 'Malformed Pull clients: ["a",1]'],
    [{ cookie: null, earliest: { a: 0 } }, 'Malformed Pull earliest: {"a":0}'],
    [{ cookie: null, earliest: { a: 1, b: 0 } }, 'Malformed Pull earliest: {"a":1,"b":0}'],
    [{ cookie: null, checksumRows: 0 }, 'Malformed Pull checksumRows: 0'],
    [{ cookie: null, refetch: 1 }, 'Malformed Pull refetch: 1'],
    [{ cookie: null, toString: 1 }, 'Malformed Pull toString: 1'],
    [JSON.parse('{"cookie":null,"__proto__":{"cursor":"c"}}'), 'Malformed Pull __proto__: {"cursor":"c"}'],
  ] as const)
    expect(() => parsePullBody(JSON.stringify(body)), JSON.stringify(body)).toThrow(message);
  expect(() => parsePullBody('not json')).toThrow();
  for (const body of ['null', '[]', '"text"']) expect(() => parsePullBody(body), body).toThrow(`Malformed Pull body: ${body}`);
});

test('accepts only recognized shared space and connection query parameters, rejecting private space parameters in URLs', () => {
  const request = { cookie: { version: 3, nonce: 7 }, cursor: 'c', landed: 'l', atLeast: 2, incarnation: 5 };
  expect(parsePullRequest(new URL(pullURL('https://sync.test/cabinet', request)))).toEqual(request);
  expect([...new URL(pullURL('https://sync.test/space')).searchParams.keys()]).toEqual(['v']);
  for (const name of ['client', 'range', 'refetch'])
    expect(() => parsePullRequest(new URL(`${pullURL('https://sync.test/space')}&${name}=1`))).toThrow(`Malformed Pull param: "${name}"`);
  // A count past the integers a number holds exactly would reach the space as some other number.
  for (const [name, what] of [
    ['atLeast', 'Pull floor'],
    ['incarnation', 'Pull incarnation'],
  ])
    expect(() => parsePullRequest(new URL(`${pullURL('https://sync.test/space')}&${name}=9007199254740993`))).toThrow(
      `Malformed ${what}: "9007199254740993"`,
    );
});
