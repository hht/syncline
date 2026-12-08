import { expect, test, vi } from 'vitest';
import { confirmed } from '../../src/cloudflare/durable-object.ts';
import { answersOf, object, pull, pullResponse, space } from '../worker/test-space.ts';

// A private space's streamed pull in the real Workers runtime: the answers after the first are produced once the response has left.

test('one HTTP pull response carries the chunks the device would pull one at a time', async () => {
  const name = space();
  const text = 'x'.repeat(300_000);
  await object(name).importNotes([1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => ({ id: `n${id}`, text })));
  const streamed = await answersOf(await pullResponse(name, null));
  const pulled = [await pull(name, null)];
  for (let next = pulled[0]?.next; next !== undefined; next = pulled.at(-1)?.next) pulled.push(await pull(name, null, next));
  expect(pulled.length).toBeGreaterThan(2);
  expect(streamed).toEqual(pulled);
});

test('each answer after the first leaves only once the writes before it are confirmed, read before asking, and letting go returns the rest', async () => {
  let returned = false;
  let synced = 0;
  let syncedBeforeTwo: number | undefined;
  const rest = (function* () {
    try {
      // What an answer reads must be read before confirmation is asked for, so every write it saw is covered
      syncedBeforeTwo = synced;
      yield 'two';
      yield 'three';
    } finally {
      returned = true;
    }
  })();
  const sync = Promise.withResolvers<void>();
  const answers = confirmed('one', rest, {
    sync: () => {
      synced += 1;
      return sync.promise;
    },
  });
  expect((await answers.next()).value).toBe('one');
  const second = answers.next();
  await vi.waitFor(() => expect(synced).toBe(1));
  const held = await Promise.race([second.then(() => 'sent'), new Promise((resolve) => setTimeout(() => resolve('held'), 50))]);
  expect(held).toBe('held');
  sync.resolve();
  expect([(await second).value, syncedBeforeTwo]).toEqual(['two', 0]);
  await answers.return();
  expect(returned).toBe(true);
});

test('letting go of the answers returns the rest before any is asked for, and while one waits for confirmation', async () => {
  const states: boolean[] = [];
  for (const asked of [0, 2]) {
    let returned = false;
    const rest = (function* () {
      try {
        yield 'one';
        yield 'two';
      } finally {
        returned = true;
      }
    })();
    // The object takes the first answer before it answers
    const answers = confirmed(rest.next().value as string, rest, { sync: () => new Promise(() => undefined) });
    for (let n = 0; n < asked; n += 1) void answers.next();
    await answers.return?.();
    states.push(returned);
  }
  expect(states).toEqual([true, true]);
});
