import { env, exports } from 'cloudflare:workers';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterAll, expect, test, vi } from 'vitest';
import { subscriptionHash } from '../../src/cloud/buckets.ts';
import { landedAt } from '../../src/cloud/position.ts';
import { forwardShared, type SharedIdentity } from '../../src/cloudflare/shared.ts';
import { shardCount } from '../../src/cloudflare/shared-forward.ts';
import { bearer, type Poke, subprotocol } from '../../src/protocol/messages.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { protocolVersion } from '../../src/protocol/version.ts';
import { eachHostile, expectTaken, refusal } from '../support/test-hostile.ts';
import { fannedOut } from '../worker/test-shared.ts';
import { inbox } from '../worker/test-socket.ts';
import { recording } from '../worker/test-space.ts';

// Shared space entry in entry Workers: canonicalizes URLs routed to cached entrypoints and rejects malformed queries with 400.

afterAll(() => fannedOut('cabinet'));

const url = 'https://sync.test/cabinet';
const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });

/** Invokes forwardShared directly and records requests routed to the cached entrypoint. */
async function forwarded(target: string, headers: Record<string, string> = {}, method = 'GET') {
  const { seen, target: entry } = recording();
  const route = {
    entry: () => entry,
    broadcast: env.CABINET_BROADCAST,
    space: 'cabinet',
    definition: { schema: { project }, rules: { public: { project: {} } } },
  };
  const response = await forwardShared(
    new Request(target, { method, headers: { Authorization: 'Bearer t', ...headers } }),
    route,
    async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER }),
  );
  return { response, seen };
}

test('normalizes cache keys for cached entrypoint: canonicalizes query order and cursor, strips headers, and rejects non-GET or invalid queries', async () => {
  const at = '{ "nonce": 7, "version": 3 }';
  const cursor = landedAt({ version: 3, nonce: 7 });
  const canonical = pullURL(url, { cookie: null, cursor, atLeast: 5 });
  const shuffled = `${url}?atLeast=5&cursor=${encodeURIComponent(cursor)}&v=${protocolVersion}`;
  const respelled = `${url}?v=${protocolVersion}&cursor=${encodeURIComponent(` { "tail": { "at": ${at} }, "extra": 1, "round": { "to": ${at}, "from": ${at} }, "full": false } `)}&atLeast=5`;
  for (const [target, headers] of [
    [canonical, {}],
    [shuffled, { 'X-Forwarded-Host': 'evil.example', Forwarded: 'host=evil', 'X-HTTP-Method-Override': 'POST' }],
    [respelled, {}],
  ] as const) {
    const { response, seen } = await forwarded(target, headers);
    expect(response.status).toBe(200);
    expect(seen.map((request) => request.url)).toEqual([canonical]);
    expect([...(seen[0]?.headers.keys() ?? [])]).toEqual([]);
  }
  for (const target of [
    `${canonical}&x=1`,
    `${url}?v=${protocolVersion}&atLeast=NaN`,
    `${url}?v=${protocolVersion}&atLeast=1e9`,
    `${url}?v=${protocolVersion}&cookie=abc`,
  ]) {
    const { response, seen } = await forwarded(target);
    expect(response.status).toBe(400);
    expect(seen).toEqual([]);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { response, seen } = await forwarded(canonical, {}, method);
    expect(response.status).toBe(405);
    expect(seen).toEqual([]);
  }
});

test('lets pages on any origin pull: answers the preflight, and pulls and their rejections allow any origin', async () => {
  const preflight = await exports.default.fetch(url, {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.test', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
  });
  expect([preflight.status, preflight.headers.get('Access-Control-Allow-Origin')]).toEqual([204, '*']);
  const canonical = pullURL(url, { cookie: null });
  const responses = [
    (await forwarded(canonical)).response,
    (await forwarded(canonical, {}, 'POST')).response,
    (await forwarded(`${canonical}&x=1`)).response,
  ];
  expect(responses.map((response) => [response.status, response.headers.get('Access-Control-Allow-Origin')])).toEqual([
    [200, '*'],
    [405, '*'],
    [400, '*'],
  ]);
});

test('passes a cursor it does not recognize through unchanged, for the space to answer with a reset', async () => {
  const target = pullURL(url, { cookie: null, cursor: 'from-an-older-deploy' });
  const { response, seen } = await forwarded(target);
  expect(response.status).toBe(200);
  expect(seen.map((request) => request.url)).toEqual([target]);
});

test('returns 400 without forwarding to broadcast shards on unrecognized WebSocket query parameters', async () => {
  const shards: Request[] = [];
  const route = {
    entry: () => ({ fetch: async () => new Response('{}') }),
    broadcast: { getByName: () => ({ fetch: async (request: Request) => shards.push(request) && new Response(null) }) },
    space: 'cabinet',
    definition: { schema: { project }, rules: { public: { project: {} } } },
  };
  for (const target of [`${url}?v=${protocolVersion}&cookie=abc`, `${pullURL(url, { cookie: null })}&x=1`]) {
    const request = new Request(target, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` } });
    const response = await forwardShared(request, route as never, async () => ({
      buckets: [['public']],
      expiresAt: Number.MAX_SAFE_INTEGER,
    }));
    expect(response.status, target).toBe(400);
  }
  expect(shards).toEqual([]);
});

test("routes each WebSocket to a random one of the definition's broadcast shards, 16 unless the definition sets shards", async () => {
  const shards: string[] = [];
  const route = (shardsSet?: number) => ({
    entry: () => ({ fetch: async () => new Response('{}') }),
    broadcast: { getByName: (name: string) => ({ fetch: async () => shards.push(name) && new Response(null) }) },
    space: 'cabinet',
    definition: { schema: { project }, rules: { public: { project: {} } }, ...(shardsSet && { shards: shardsSet }) },
  });
  const random = vi.spyOn(Math, 'random');
  try {
    for (const [shardsSet, drawn] of [
      [undefined, 0],
      [undefined, 0.9999],
      [2, 0.9999],
    ] as const) {
      random.mockReturnValueOnce(drawn);
      const request = new Request(pullURL(url, { cookie: null }), {
        headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` },
      });
      await forwardShared(request, route(shardsSet) as never, async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER }));
    }
  } finally {
    random.mockRestore();
  }
  expect(shards).toEqual(['cabinet#0', 'cabinet#15', 'cabinet#1']);
});

// Parsing the rules costs Worker CPU, which Cloudflare bills, so a definition's rules are parsed once, not on every request.
test('the bucket rules of a definition are read once, however many requests it routes', async () => {
  let reads = 0;
  const rules = { public: { project: {} } };
  const definition = {
    schema: { project },
    get rules() {
      reads += 1;
      return rules;
    },
  };
  const route = {
    entry: () => ({ fetch: async () => new Response('{}') }),
    broadcast: { getByName: () => undefined },
    space: 'cabinet',
    definition,
  };
  for (const _ of [1, 2]) {
    const request = new Request(pullURL(url, { cookie: null }), { headers: { Authorization: 'Bearer t' } });
    await forwardShared(request, route as never, async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER }));
  }
  expect(reads).toBe(1);
});

// The headers are a contract between the entry and the space, which a gradual deployment may run at different versions.
test('a WebSocket reaches its shard carrying its expiry, its subscription as JSON, and the hash of the subscription', async () => {
  const forwarded: Request[] = [];
  const route = {
    entry: () => ({ fetch: async () => new Response('{}') }),
    broadcast: { getByName: () => ({ fetch: async (request: Request) => forwarded.push(request) && new Response(null) }) },
    space: 'cabinet',
    definition: { schema: { project }, rules: { public: { project: {} } } },
  };
  const request = new Request(pullURL(url, { cookie: null }), {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` },
  });
  const expiresAt = Date.now() + 60_000;
  await forwardShared(request, route as never, async () => ({ buckets: [['public']], expiresAt }));
  const headers = forwarded[0]?.headers;
  expect([headers?.get('Syncline-Expires'), headers?.get('Syncline-Subscription'), headers?.get('Syncline-Sub')]).toEqual([
    String(expiresAt),
    JSON.stringify(['["public"]']),
    await subscriptionHash(['["public"]']),
  ]);
});

// The entry draws a shard below the count and the space fans out to as many: a count that is not a positive integer would route
// devices to a shard that receives no rounds, or fan out to none, and one past 10,000 would fail every server write.
test('a shard count that is not a positive integer of at most 10,000 throws in shardCount, which the entry routes by and the space fans out by', async () => {
  for (const shards of [0, -1, 1.5, Number.NaN, 10_001]) {
    const definition = { schema: { project }, rules: { public: { project: {} } }, shards };
    expect(() => shardCount(definition)).toThrow(`shards must be a positive integer of at most 10000: ${shards}`);
    const route = { entry: () => undefined, broadcast: { getByName: () => undefined }, space: 'cabinet', definition };
    const request = new Request(pullURL(url, { cookie: null }), {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` },
    });
    await expect(
      forwardShared(request, route as never, async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER })),
    ).rejects.toThrow('shards must be a positive integer');
  }
});

test('a cached entrypoint called without props fails instead of serving a pull to an unknown subscription', async () => {
  const target = pullURL(url, { cookie: null });
  const subscription = ['["public"]'];
  const props = { space: 'cabinet', subscription, sub: await subscriptionHash(subscription) };
  expect((await exports.TestCabinetEntry({ props }).fetch(target)).status).toBe(200);
  const outcome = await exports.TestCabinetEntry.fetch(target).then(
    async (response) => `${response.status} ${await response.text()}`,
    (error: unknown) => `threw ${String(error)}`,
  );
  expect(outcome).toBe(
    'threw Error: SynclineSharedEntry received no props: reach it through forwardShared with entry ctx.exports.X, not ctx.exports.X.fetch',
  );
});

test('forwardShared subscribes to the buckets verify returns, or throws naming them', async () => {
  const definition = { schema: { project }, rules: { public: { project: {} } } };
  await eachHostile([[['public']], [['public'], ['public']], [['public', 1]], [['nope']], [[1]], ['public']], async (buckets) => {
    const props: unknown[] = [];
    const entry = (options: { props: unknown }) => props.push(options.props) && { fetch: async () => new Response('{}') };
    const route = { entry, broadcast: { getByName: () => undefined }, space: 'cabinet', definition };
    const outcome = await forwardShared(
      new Request(pullURL(url, { cookie: null }), { headers: { Authorization: 'Bearer t' } }),
      route as never,
      async () => ({ buckets, expiresAt: Number.MAX_SAFE_INTEGER }) as never,
    ).then(
      () => undefined,
      // Escaped: a lone surrogate in the message would break the test runner's connection to workerd
      (error: unknown) => JSON.stringify(String(error)),
    );
    const every =
      Array.isArray(buckets) && buckets.every((bucket) => Array.isArray(bucket) && bucket.length === 1 && bucket[0] === 'public');
    if (every) {
      expect(outcome).toBeUndefined();
      expect(props).toMatchObject([{ space: 'cabinet', subscription: buckets.length === 0 ? [] : ['["public"]'] }]);
    } else expect(outcome).toMatch(/bucket/i);
  });
});

test('forwardShared takes the route as documented, or throws naming the field', async () => {
  const definition = { schema: { project }, rules: { public: { project: {} } } };
  const entry = () => ({ fetch: async () => new Response('{}') });
  const route = { entry, broadcast: { getByName: () => undefined }, space: 'cabinet', definition };
  const forwarding = (changed: Record<string, unknown>) =>
    refusal(() =>
      forwardShared(
        new Request(pullURL(url, { cookie: null }), { headers: { Authorization: 'Bearer t' } }),
        { ...route, ...changed } as never,
        async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER }),
      ),
    );
  await eachHostile(['cabinet', 'é'], async (space) =>
    expectTaken(await forwarding({ space }), typeof space === 'string' && space !== '' && space.isWellFormed(), 'space'),
  );
  await eachHostile([entry], async (value) => expectTaken(await forwarding({ entry: value }), value === entry, 'entry'));
  // Checked on every request: a WebSocket never calls the entry, and an entry giving nothing has no fetch to call.
  const upgrade = new Request(pullURL(url, { cookie: null }), {
    headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` },
  });
  const websocket = () =>
    forwardShared(upgrade, { ...route, entry: 1 } as never, async () => ({ buckets: [['public']], expiresAt: Number.MAX_SAFE_INTEGER }));
  expect(await refusal(websocket)).toMatch('route entry must be ctx.exports');
  expect(await forwarding({ entry: () => undefined })).toMatch('route entry must be ctx.exports');
  expect(await forwarding({ definition: { ...definition, schema: 'x' } })).toMatch('schema must be a record of Drizzle SQLite tables');
  await eachHostile([route.broadcast], async (value) =>
    expectTaken(await forwarding({ broadcast: value }), value === route.broadcast, 'broadcast'),
  );
});

// The subscription crosses from the entry Worker to the shard and to the space in a header: workerd keeps text past Latin-1 there,
// which fetch elsewhere refuses to put in a header at all.
test('a subscription to buckets named past Latin-1 reaches the space and the shard unchanged', async () => {
  const space = env.CABINET.getByName('cabinet');
  const ids = ['é', '😀', 'χώρος'];
  for (const id of ids) await space.publish(id);
  const definition = { schema: { project }, rules: { one: { project: { by: ['id'] } } }, shards: 2 };
  const route = { entry: exports.TestCabinetEntry, broadcast: env.CABINET_BROADCAST, space: 'cabinet', definition };
  for (const id of ids) {
    const verify = async (): Promise<SharedIdentity> => ({ buckets: [['one', id]], expiresAt: Number.MAX_SAFE_INTEGER });
    const put = (status: string) => ({ op: 'put', table: 'project', key: { id }, row: { id, status } });
    const pull = new Request(pullURL(url, { cookie: null }), { headers: { Authorization: 'Bearer t' } });
    const pulled = (await (await forwardShared(pull, route, verify)).json()) as Poke;
    expect(pulled.patch).toEqual([{ op: 'clear' }, put('published')]);
    const upgrade = new Request(pullURL(url, { cookie: pulled.cookie }), {
      headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `${subprotocol}, ${bearer}t` },
    });
    const socket = (await forwardShared(upgrade, route, verify)).webSocket;
    if (!socket) throw new Error('Expected WebSocket upgrade response');
    const next = inbox(socket);
    expect(await next()).toMatchObject({ message: { cookie: pulled.cookie, patch: [] } });
    await space.publish(id, 'draft');
    expect(await next()).toMatchObject({ message: { patch: [put('draft')] } });
    socket.close();
  }
});
