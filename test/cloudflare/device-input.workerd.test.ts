import { runInDurableObject } from 'cloudflare:test';
import { expect, test } from 'vitest';
import { expiresHeader, spaceHeader } from '../../src/cloudflare/forward.ts';
import type { Poke } from '../../src/protocol/messages.ts';
import { pullURL } from '../../src/protocol/pull-url.ts';
import { answerOf, object, online, put, url } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// What a private space reads from devices: an HTTP pull body as it streams in, in chunks the network cuts anywhere, and only text messages.

test('a pull body split inside a character reads that character whole', async () => {
  const { name, phone } = await online(1);
  phone.socket.send(JSON.stringify([{ client: 'c€', id: 1, first: true, changes: [put('note', { id: 'n1', text: 'euro' })] }]));
  await phone.next();
  const bytes = new TextEncoder().encode(JSON.stringify({ cookie: null, clients: ['c€'] }));
  // '€' takes three bytes: the first chunk ends after the first of them
  const cut = bytes.indexOf(0xe2) + 1;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  });
  const headers = { [expiresHeader]: String(Number.MAX_SAFE_INTEGER), [spaceHeader]: name };
  // Handed to the object as is: a request through its stub arrives in one chunk
  const lmids = await runInDurableObject(object(name), async (instance: TestSpace) => {
    const response = await instance.fetch(new Request(pullURL(url), { method: 'POST', body, headers, duplex: 'half' } as RequestInit));
    return ((await answerOf(response)) as Poke).lmids;
  });
  expect(lmids).toEqual({ 'c€': 1 });
});

test('closes with 1003 on binary messages, saying only text is taken, and reports connection.closed as every close by the cloud', async () => {
  const { name, phone: device } = await online(1);
  const reason = new Promise((resolve) => device.socket.addEventListener('close', (event) => resolve(event.reason)));
  device.socket.send(new Uint8Array([1]));
  expect(await device.next()).toEqual({ close: 1003 });
  expect(await reason).toBe('text only');
  expect(await object(name).events()).toContain('connection.closed');
});
