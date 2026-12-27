import { env, exports } from 'cloudflare:workers';
import { expect, test, vi } from 'vitest';
import { confirmed, eraseSpace } from '../../src/cloudflare/durable-object.ts';
import { unframe } from '../../src/protocol/frames.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { answersOf, object, pull, pullResponse, space, url } from '../worker/test-space.ts';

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

test('a stream whose token expires ends between answers, giving nothing written after, as a new pull is refused', async () => {
  const name = space();
  await object(name).importNotes(Array.from({ length: 40 }, (_, id) => ({ id: `n${id + 10}`, text: 'x'.repeat(300_000) })));
  const expiresAt = Date.now() + 1000;
  const pulled = () =>
    exports.default.fetch(pullURL(url), {
      method: 'POST',
      body: JSON.stringify({ cookie: null }),
      headers: { Authorization: `Bearer ${name}.${expiresAt}` },
    });
  const answers = unframe((await pulled()).body as ReadableStream<Uint8Array>)[Symbol.asyncIterator]();
  const read = [JSON.parse((await answers.next()).value as string)];
  await new Promise((resolve) => setTimeout(resolve, expiresAt - Date.now() + 100));
  await object(name).importNotes([{ id: 'z', text: 'written after the token expired' }]);
  for (let next = await answers.next(); !next.done; next = await answers.next()) read.push(JSON.parse(next.value));
  const ids = read.flatMap(({ patch }) => (patch as { row?: { id: string } }[]).map((op) => op.row?.id));
  // The runtime may read answers ahead before the token expired, but none after
  expect([ids.includes('z'), 'next' in read.at(-1), (await pulled()).status]).toEqual([false, true, 401]);
});

test('erasing the space breaks a stream left open, giving no answer after', async () => {
  const name = space();
  await object(name).importNotes(Array.from({ length: 40 }, (_, id) => ({ id: `n${id + 10}`, text: 'x'.repeat(300_000) })));
  const answers = unframe((await pullResponse(name, null)).body as ReadableStream<Uint8Array>)[Symbol.asyncIterator]();
  await answers.next();
  await eraseSpace(env.SPACE, name);
  await expect(answers.next()).rejects.toThrow('Space erased');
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

test('a pull whose token expires while its body is still arriving is refused, as one sent after is', async () => {
  const name = space();
  await object(name).importNotes([{ id: 'n1', text: 'x' }]);
  const expiresAt = Date.now() + 1000;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode('{"cookie":'));
      await new Promise((resolve) => setTimeout(resolve, expiresAt - Date.now() + 50));
      controller.enqueue(new TextEncoder().encode('null}'));
      controller.close();
    },
  });
  const init = { method: 'POST', body, duplex: 'half', headers: { Authorization: `Bearer ${name}.${expiresAt}` } };
  const response = await exports.default.fetch(pullURL(url), init as RequestInit);
  expect([response.status, await response.text()]).toEqual([401, '']);
});
