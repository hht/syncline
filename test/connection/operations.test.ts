import { afterAll, expect, test } from 'vitest';
import { invalidPush, overQuota, pullNeeded, pushFailed, tooManyConnections } from '../../src/protocol/messages.ts';
import { protocolVersion } from '../../src/protocol/version.ts';
import { schemaMismatch } from '../../src/tables/declaration.ts';
import { tokens } from '../support/test-entry.ts';
import { captureReported } from '../support/test-errors.ts';
import { random } from '../support/test-random.ts';
import { garbled } from '../support/test-requests.ts';
import { rustLimits } from '../support/test-rust.ts';
import { picker, takeStep } from '../support/test-skeleton.ts';
import { Operated } from './test-operations.ts';

// A device's connection through any order of app calls, network events, tokens, timers, and storage faults a random seed gives, and what
// must hold whatever the order. Once started it always has something coming that moves it on; stopped, it leaves nothing behind; a call
// that waits for it ends, and only once its writes were confirmed if it succeeds. Once nothing fails it catches up in bounded time, then
// asks for nothing more, and while the cloud is out of reach it asks no more often than its delays allow.

const { receiveTimeout, pingAfter, pongWithin, maxDelay } = rustLimits();
/** The longest catching up takes once nothing fails: finding a silent connection lost, the longest delay, and a token never given. */
const longest = pingAfter + pongWithin + maxDelay + receiveTimeout;
const uploadDelay = 3000;
/** How long the cloud stays out of reach. */
const outage = 1_800_000;
const codes = [1000, 1006, 1012, tooManyConnections, pushFailed, overQuota, pullNeeded, schemaMismatch, invalidPush];

type Pick = ReturnType<typeof picker>;
type Actions = [number, () => unknown][];

/** Situations the scripts must have been in, by how many times they were. */
const met = new Map(
  [
    ...codes.map((code) => `closed with ${code}`),
    'storage faults',
    'updates needed',
    'pulls that failed while connected',
    'calls that caught up',
    'calls that failed',
  ].map((situation) => [situation, 0]),
);
const meet = (situation: string, is: unknown = true) => {
  const times = met.get(situation);
  if (times === undefined) throw new Error(`situation not listed: ${situation}`);
  if (is) met.set(situation, times + 1);
};
/** How many scripts ran: fewer than all, as when one is run alone, need not have been in each. */
let ran = 0;

/** The cloud closes a connection. */
function closeOne({ accepted }: Operated['network'], pick: Pick) {
  const socket = pick([...accepted].filter(({ readyState }) => readyState === 1));
  const code = pick(codes) as number;
  if (socket) meet(`closed with ${code}`);
  socket?.close(code, 'closed by the test');
}

/** What the network and the timers do. */
const events = ({ network, pass }: Operated, pick: Pick): Actions => [
  [40, () => network.deliver()],
  [14, () => network.handshake()],
  [14, () => network.respond()],
  [14, () => network.arrive()],
  [14, pass],
  [2, () => network.breakOne()],
  [2, () => network.silenceOne()],
  [4, () => network.failOne()],
  [1, () => network.garbleOne()],
  [8, () => closeOne(network, pick)],
];

/** What the app and the cloud do besides. */
const actions = (operated: Operated, pick: Pick): Actions => [
  ...events(operated, pick),
  [8, () => operated.write(false)],
  [2, () => operated.write(true)],
  [4, () => operated.commit()],
  [4, () => operated.call()],
  [1, () => operated.call({ discardPending: false })],
  [1, () => operated.call({ discardPending: true })],
  [1, () => operated.connection.reconnect()],
  [2, () => operated.run(false)],
  [operated.started ? 0 : 20, () => operated.run(true)],
  [5, () => operated.cloud.write()],
  [1, () => operated.cloud.redeploy()],
  [1, () => operated.speak(protocolVersion + (pick([0, 0, -1, 1]) as number))],
  [6, () => faulty(operated, pick)],
];

/** An event during which a statement of the device's storage fails. */
async function faulty(operated: Operated, pick: Pick) {
  operated.faults.arm(1 + (pick([...Array(12).keys()]) as number));
  await takeStep(pick, events(operated, pick), undefined, operated.rest);
  meet('storage faults', !operated.faults.disarm());
}

function check(operated: Operated) {
  const { network, connection, started } = operated;
  const { updateNeeded, connected, downloadError } = connection.status();
  const due = operated.due - operated.clock;
  expect(network.live(0), 'connections at once').toBeLessThanOrEqual(1);
  // A write left open holds up everything else
  if (started && !updateNeeded && !operated.writing) expect(due, 'when something moves the device on').toBeLessThanOrEqual(receiveTimeout);
  if (!started || updateNeeded) {
    const asking = network.ready().filter((kind) => kind === 'respond' || kind === 'arrive');
    expect([network.live(0), asking], 'left behind once stopped').toEqual([0, []]);
    // A write made while the app must update opens a window for its upload, which closes with nothing to upload on
    if (!started && !operated.writing) expect(operated.due, 'timers left behind once stopped').toBe(Number.POSITIVE_INFINITY);
  }
  meet('updates needed', updateNeeded);
  meet('pulls that failed while connected', connected && downloadError);
  const pending = new Set(operated.pending());
  for (const { ended, ...call } of operated.ended()) {
    meet(`calls that ${ended}`);
    if (ended === 'failed') continue;
    expect([call.caughtUp, call.pending.filter((write) => pending.has(write))], 'a call that succeeded').toEqual([true, []]);
  }
  if (!started) expect(operated.calls, 'calls waiting once stopped').toEqual([]);
}

/** Runs what the network has, then the next timer, until the device caught up; returns how long it took. */
async function settle(operated: Operated, refusals: () => number) {
  const { network } = operated;
  const from = operated.clock;
  let restarted = 0;
  for (let event = 0; event < 2000; event += 1) {
    const [kind] = network.ready();
    if (operated.connection.status().updateNeeded || refusals() > restarted) {
      // A device the cloud was too new for, or refused the uploads of, waits for the app to start again
      restarted = refusals();
      operated.run(false);
      operated.run(true);
    } else if (kind) network[kind]();
    else if (operated.converged()) return operated.clock - from;
    else await operated.pass();
    await operated.rest();
    check(operated);
  }
  throw new Error(`not caught up: ${JSON.stringify(operated.connection.status())}`);
}

/** Lets `span` milliseconds go by, giving what the network has to `meanwhile`. */
async function during(operated: Operated, span: number, meanwhile: (kind: ReturnType<Operated['network']['ready']>[number]) => void) {
  for (const from = operated.clock; operated.clock < from + span; await operated.rest()) {
    const [kind] = operated.network.ready();
    if (kind) meanwhile(kind);
    else expect(await operated.pass(), 'something moves the device on').toBe(true);
  }
}

const first = Number(process.env.SEED ?? 0);
const scripts = Array.from({ length: 40 }, (_, index) => [first + index, index % 2 === 0 ? 'private' : 'shared'] as const);

test.for(scripts)('seed %i: a %s space, in any order of events, then catching up once nothing fails', async ([seed, kind]) => {
  ran += 1;
  const reported = captureReported();
  const refused = () => reported.filter((message) => message.includes(`code ${invalidPush}`)).length;
  const pick = picker(random(seed + 0.5));
  const operated = new Operated(seed, kind, pick([undefined, uploadDelay]));
  operated.run(true);
  for (let round = 0; round < 6; round += 1) {
    operated.token = () => pick([...tokens, 'never']);
    for (let step = 0; step < 50; step += 1) {
      await takeStep(pick, actions(operated, pick), undefined, operated.rest);
      check(operated);
    }
    await operated.calm();
    expect(await settle(operated, refused)).toBeLessThanOrEqual(longest);
  }
  operated.call();
  await operated.rest();
  check(operated);
  expect(operated.calls).toEqual([]);
  expect(operated.connection.status()).toMatchObject({
    connected: true,
    connecting: false,
    downloading: false,
    pending: 0,
    hasSynced: true,
  });

  operated.asked = { tokens: 0, pulls: 0, sockets: 0 };
  await during(operated, 600_000, (ready) => operated.network[ready]());
  expect(operated.asked).toEqual({ tokens: 0, pulls: 0, sockets: 0 });
  operated.close();
  const expected = [
    'Error code 9: ',
    `invalid notification: ${garbled}`,
    `invalid pull response: ${garbled}`,
    'cloud rejected unrecognized push',
  ];
  expect(reported.filter((message) => !expected.some((start) => message.startsWith(start)))).toEqual([]);
});

test.for(scripts)(
  'seed %i: a %s space, asking no more often than its delays allow while the cloud is out of reach',
  async ([seed, kind]) => {
    ran += 1;
    captureReported();
    const pick = picker(random(seed + 0.25));
    const operated = new Operated(seed, kind, undefined);
    operated.run(true);
    for (let step = 0; step < 100; step += 1) await takeStep(pick, actions(operated, pick), undefined, operated.rest);
    await operated.calm();
    operated.run(false);
    operated.run(true);
    // Tokens given, so that what carries them fails, refused by the cloud or the app, or never given
    const token = pick(['valid', 'valid', 'revoked', undefined, 'never']);
    operated.token = () => token;
    const { network } = operated;
    operated.asked = { tokens: 0, pulls: 0, sockets: 0 };
    await during(operated, outage, (ready) => (ready === 'respond' || ready === 'arrive' ? network.failOne() : network.breakOne()));
    // An attempt every half of the longest delay on average, each asking for two tokens at most: twice that leaves room for chance
    const attempts = (2 * outage) / (maxDelay / 2);
    expect(operated.asked.pulls + operated.asked.sockets).toBeLessThan(attempts);
    expect(operated.asked.tokens).toBeLessThan(2 * attempts);
    operated.close();
  },
);

afterAll(() => {
  if (ran === 2 * scripts.length) expect([...met].filter(([, times]) => times < 5)).toEqual([]);
});
