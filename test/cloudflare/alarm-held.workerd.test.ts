import { runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { object, space } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// A promise left to run unheld does not keep the object from eviction: arming after a write or a schedule change goes to waitUntil, so the
// alarm is set before the object can go, and an idle space still wakes for its exports and callbacks.
// @see https://developers.cloudflare.com/durable-objects/api/state/#waituntil

test('arming the alarm after a server write and after scheduling or cancelling a callback is held with waitUntil', () =>
  runInDurableObject(object(space()), async (instance: TestSpace, state) => {
    const held: Promise<unknown>[] = [];
    const waitUntil = state.waitUntil.bind(state);
    state.waitUntil = (promise) => {
      held.push(promise);
      waitUntil(promise);
    };
    instance.remind('weekly', Date.now() + 3_600_000);
    instance.forget('weekly');
    instance.importNotes([{ id: 'n1', text: 'stamp' }]);
    expect(held).toHaveLength(3);
    await Promise.all(held);
    expect(Number(await state.storage.getAlarm()) - Date.now()).toBeLessThanOrEqual(60_000);
  }));
