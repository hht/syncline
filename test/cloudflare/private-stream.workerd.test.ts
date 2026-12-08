import { expect, test } from 'vitest';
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
