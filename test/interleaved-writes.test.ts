import { afterEach, expect, test } from 'vitest';
import type { SynclineEvent } from '../src/cloud/events.ts';
import { Server } from '../src/cloud/server.ts';
import { Space } from '../src/cloud/space.ts';
import type { Hint, Mutation, Poke, Value } from '../src/protocol/messages.ts';
import type { Device } from './support/test-device.ts';
import { holds, rows } from './support/test-roundtrip.ts';
import { createWorkbook, install, workbook } from './support/test-schema.ts';
import { RecordingSocket } from './support/test-sockets.ts';
import { cloudStorage } from './support/test-storage.ts';

// A server write or a resubmit an integrator makes from onEvent while a push, server write, or resubmit runs commits between that write's
// steps or after them: devices online, whether or not a pull of theirs is in flight, still end up with every row, and none reconnects.

const opened: Device[] = [];
afterEach(() => {
  for (const device of opened.splice(0)) device.close();
});

const put = (client: string, id: number, row: Record<string, Value>): Mutation => ({
  client,
  id,
  changes: [{ op: 'put', table: 'workbook', row }],
});
/** Held: the cloud does not declare the column. */
const held = (client: string, id: number) => put(client, id, { id: `${client}${id}`, settings: 1 });
/** Runs after the cloud drops its retired column. */
const dropping = (client: string, id: number) => put(client, id, { id: `${client}${id}`, note: 'kept', retired: 1 });

/**
 * A space whose onEvent runs `nested` through the server (as an integrator's Durable Object calls `mutate` or `resubmit`) on the first
 * event of type `on` once armed (`fire` arms it again), a fake pusher's socket, and one installed device whose socket is open.
 */
async function setup(on: SynclineEvent['type'], nested: (server: Server<RecordingSocket>) => void, armed = true) {
  const cloud = cloudStorage(createWorkbook);
  let fired = !armed;
  const events = (event: SynclineEvent) => {
    if (event.type !== on || fired) return;
    fired = true;
    nested(server);
  };
  const space = new Space(cloud, [workbook], { events, retired: ['workbook.retired'] });
  const pusher = new RecordingSocket();
  const tablet = new RecordingSocket();
  // Listed first, so a broadcast reaches it before the device; expire() makes the next broadcast close it.
  const stale = new RecordingSocket();
  stale.serializeAttachment({ expiresAt: Number.POSITIVE_INFINITY, acceptedAt: 0 });
  const expire = () => stale.serializeAttachment({ expiresAt: 0, acceptedAt: 0 });
  const sockets = () => [stale, pusher, tablet];
  const server: Server<RecordingSocket> = new Server(
    { acceptWebSocket: () => undefined, getWebSockets: sockets },
    space,
    undefined,
    events,
  );
  const device = await install(space);
  opened.push(device.device);
  server.accept(pusher, space.head(), Number.POSITIVE_INFINITY);
  server.accept(tablet, device.device.private.cookie(), Number.POSITIVE_INFINITY);
  const fire = () => {
    fired = false;
  };
  return { cloud, space, server, pusher, tablet, device, fire, expire };
}

/**
 * Hands the device what its socket received, with a pull in flight when `pulling` (answered with the state before, as a pull racing
 * the writes is), then pulls over HTTP while it is behind; throws when a message does not chain, which makes a device reconnect.
 */
async function deliver(context: Awaited<ReturnType<typeof setup>>, pulling: boolean, write: () => void) {
  const { server, tablet, device } = context;
  const mirror = device.device.private;
  for (const text of tablet.sent.splice(0)) await mirror.notified(JSON.parse(text) as Poke | Hint, false);
  const request = () => JSON.parse(JSON.stringify(mirror.pullRequest()));
  const answer = (pull: unknown) => JSON.parse(server.pulls(pull as never, Number.MAX_SAFE_INTEGER).next().value as string);
  const racing = pulling ? answer(request()) : undefined;
  write();
  for (const text of tablet.sent.splice(0))
    if (!(await mirror.notified(JSON.parse(text) as Poke | Hint, pulling))) throw new Error('a poke did not chain: the device reconnects');
  if (racing) await mirror.receive(racing);
  for (let pulls = 0; mirror.behind(); pulls += 1) {
    if (pulls === 10) throw new Error('HTTP pulls did not catch the device up');
    await mirror.receive(answer(request()));
  }
}

const serverRow = (server: Server<RecordingSocket>) => server.mutate((tx) => tx.insert(workbook, { id: 'server', note: 'nested' }));

for (const pulling of [false, true]) {
  const during = pulling ? 'with a pull in flight' : 'with no pull in flight';

  test(`a server write from write.held between two steps of a push reaches a device ${during}`, async () => {
    const context = await setup('write.held', serverRow);
    const { cloud, server, pusher, device } = context;
    const batch = [put('a', 1, { id: 'a1', note: 'first' }), held('b', 1), put('c', 1, { id: 'c1', note: 'last' })];
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify(batch)));
    expect(cloud.sql.exec('SELECT id FROM workbook ORDER BY id').toArray()).toEqual([{ id: 'a1' }, { id: 'c1' }, { id: 'server' }]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from write.held after the last step of a push reaches a device ${during}`, async () => {
    const context = await setup('write.held', serverRow);
    const { cloud, server, pusher, device } = context;
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify([put('a', 1, { id: 'a1', note: 'first' }), held('b', 1)])));
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from values.dropped after a write's own commit, between two steps of a push, reaches a device ${during}`, async () => {
    const context = await setup('values.dropped', serverRow);
    const { cloud, server, pusher, device } = context;
    const batch = [put('a', 1, { id: 'a1', note: 'first' }), dropping('b', 1), put('c', 1, { id: 'c1', note: 'last' })];
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify(batch)));
    expect(cloud.sql.exec('SELECT id FROM workbook ORDER BY id').toArray()).toEqual([
      { id: 'a1' },
      { id: 'b1' },
      { id: 'c1' },
      { id: 'server' },
    ]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from values.dropped after a run's commit reaches a device ${during}`, async () => {
    const context = await setup('values.dropped', serverRow);
    const { cloud, server, pusher, device } = context;
    const batch = [dropping('b', 1), dropping('b', 2), put('c', 1, { id: 'c1', note: 'last' })];
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify(batch)));
    expect(cloud.sql.exec('SELECT count(*) AS rows FROM workbook').toArray()).toEqual([{ rows: 4 }]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from write.skipped between two steps of a push reaches a device ${during}`, async () => {
    const context = await setup('write.skipped', serverRow);
    const { cloud, server, pusher, device } = context;
    const batch = [put('a', 1, { id: 'a1', note: 'first' }), put('b', 5, { id: 'b5' }), put('c', 1, { id: 'c1', note: 'last' })];
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify(batch)));
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from write.skipped in a push that runs no write reaches a device ${during}`, async () => {
    const context = await setup('write.skipped', serverRow);
    const { cloud, server, pusher, device } = context;
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify([put('b', 5, { id: 'b5' })])));
    expect(cloud.sql.exec('SELECT id FROM workbook').toArray()).toEqual([{ id: 'server' }]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a resubmit from write.held between two steps of a push reaches a device ${during}`, async () => {
    const resubmit = (server: Server<RecordingSocket>) => server.resubmit('z', 1, [{ op: 'put', table: 'workbook', row: { id: 'z1' } }]);
    const context = await setup('write.held', resubmit, false);
    const { cloud, space, server, pusher, device, fire } = context;
    await deliver(context, false, () => server.receive(pusher, JSON.stringify([held('z', 1)])));
    fire();
    const batch = [put('a', 1, { id: 'a1', note: 'first' }), held('b', 1), put('c', 1, { id: 'c1', note: 'last' })];
    await deliver(context, pulling, () => server.receive(pusher, JSON.stringify(batch)));
    expect(space.held().map(({ client }) => client)).toEqual(['b']);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  test(`a server write from connection.closed while a server write broadcasts reaches a device ${during}`, async () => {
    const context = await setup('connection.closed', serverRow);
    const { cloud, server, device, expire } = context;
    expire();
    await deliver(context, pulling, () => server.mutate((tx) => tx.insert(workbook, { id: 'outer', note: 'first' })));
    expect(cloud.sql.exec('SELECT count(*) AS rows FROM workbook').toArray()).toEqual([{ rows: 2 }]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });

  for (const [when, prefix, skipped] of [
    ['on its first read', 'SELECT', 0],
    ['after a write committed', 'INSERT INTO "workbook"', 1],
  ] as const)
    test(`a server write from push.failed, in a push failing ${when}, reaches a device ${during}`, async () => {
      const context = await setup('push.failed', serverRow);
      const { cloud, server, pusher, tablet, device } = context;
      const before = pusher.sent.length;
      await deliver(context, pulling, () => {
        // Fails, once, the push's first statement starting with prefix once `skipped` of them ran: its head read, or its second write.
        const exec = cloud.sql.exec;
        let seen = 0;
        cloud.sql.exec = (...args) => {
          if (!args[0].startsWith(prefix) || seen++ < skipped) return exec(...args);
          cloud.sql.exec = exec;
          throw new Error('SQLITE_IOERR: disk I/O error');
        };
        const batch = [put('a', 1, { id: 'a1', note: 'first' }), put('c', 1, { id: 'c1', note: 'last' })];
        expect(() => server.receive(pusher, JSON.stringify(batch))).toThrow('disk I/O error');
        // One hint covers the push and the nested write; the pusher, closed, gets none
        expect([tablet.sent.map((text) => Object.keys(JSON.parse(text))), pusher.sent.length, pusher.closed]).toEqual([
          [['hint']],
          before,
          [1011],
        ]);
      });
      const kept = skipped ? [{ id: 'a1' }, { id: 'server' }] : [{ id: 'server' }];
      expect(cloud.sql.exec('SELECT id FROM workbook ORDER BY id').toArray()).toEqual(kept);
      holds([device.storage], workbook, rows(cloud, workbook));
    });

  test(`a server write from write.resubmitted reaches a device ${during}`, async () => {
    const context = await setup('write.resubmitted', serverRow);
    const { cloud, space, server, pusher, device } = context;
    await deliver(context, false, () => server.receive(pusher, JSON.stringify([held('z', 1)])));
    await deliver(context, pulling, () => server.resubmit('z', 1, [{ op: 'put', table: 'workbook', row: { id: 'z1' } }]));
    expect(space.held()).toEqual([]);
    holds([device.storage], workbook, rows(cloud, workbook));
  });
}

test('the pusher gets a hint carrying the push and the nested write, and the push still confirms its writes over HTTP', async () => {
  const context = await setup('write.held', serverRow);
  const { space, server, pusher } = context;
  const before = space.head();
  server.receive(pusher, JSON.stringify([put('a', 1, { id: 'a1', note: 'first' }), held('b', 1)]));
  expect(pusher.sent.slice(1).map((text) => JSON.parse(text))).toEqual([{ hint: space.head() }]);
  expect(space.pull({ cookie: before, clients: ['a', 'b'] }, 1_000_000)).toMatchObject({ lmids: { a: 1, b: 1 }, cookie: space.head() });
});
