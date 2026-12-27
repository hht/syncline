import fc from 'fast-check';
import { expect, test } from 'vitest';
import { catchUp, isNews, type Pushed, push } from '../../src/cloud/pushed.ts';
import { lean } from '../support/test-lean.ts';
import { cookieOf } from './test-fanout.ts';

// Holds what a broadcast shard sends to a connection to its Lean definition (proofs/Spec/Push.lean), whose theorems say that a device
// loses no change.

/** A round from `base`, carrying rows if `flag`, or without `base` a catch-up of a device at `cookie`, answered if `flag`. */
type Event = { base?: number; cookie: number; incarnation: number; version: number; flag: boolean };
type Script = { relevant: [number, number][]; events: Event[] };

/** What the pure functions say of an event that is news, with the changes a round holds for the connection. */
function answer(pushed: Pushed | undefined, { base, cookie, incarnation, version, flag }: Event, relevant: Script['relevant']) {
  const point = { cookie: cookieOf(version), incarnation };
  if (base === undefined) return { ...catchUp(pushed, cookieOf(cookie), point, flag), changes: [] };
  const changes = relevant.filter(([of, v]) => of === incarnation && base < v && v <= version).map(([, v]) => v);
  return { ...push(pushed, { ...point, base: cookieOf(base) }, flag ? changes.length > 0 : undefined), changes };
}

/** Each event's message with the record it leaves, as the shard composes them. */
function played({ relevant, events }: Script) {
  let pushed: Pushed | undefined;
  return events.map((event) => {
    const { incarnation, version } = event;
    let message: object | null = null;
    if (isNews({ cookie: cookieOf(version), incarnation }, pushed)) {
      const { send, changes, pushed: after } = answer(pushed, event, relevant);
      const base = send === 'empty' ? version : pushed?.cookie.version;
      if (send) message = send === 'hint' ? { incarnation, hint: version } : { incarnation, base, version, changes };
      pushed = after;
    }
    const last = pushed?.cookie.version;
    return [message, pushed ? { incarnation: pushed.incarnation, last, through: pushed.through?.version ?? last } : null];
  });
}

test('what a connection is sent and then holds is as the Lean definition says, whatever rounds and catch-ups come', () => {
  const version = fc.nat(9);
  const incarnation = fc.constantFrom(1, 1, 1, 2);
  const event = fc
    .record({ length: fc.option(fc.nat(4), { nil: undefined, freq: 4 }), cookie: version, incarnation, version, flag: fc.boolean() })
    .map(({ length, ...event }): Event => (length === undefined ? event : { ...event, base: Math.max(0, event.version - length) }));
  const relevant = fc.uniqueArray(fc.tuple(incarnation, version), { selector: String }).map((pairs) => pairs.sort(([, a], [, b]) => a - b));
  const scripts = fc.sample(fc.record({ relevant, events: fc.array(event, { maxLength: 12 }) }), { numRuns: 20_000, seed: 1 });
  expect(scripts.map(played)).toEqual(lean('push', scripts));
});
