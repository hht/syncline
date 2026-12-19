import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { expiresHeader, spaceHeader } from '../../src/cloudflare/forward.ts';
import { shardName } from '../../src/cloudflare/shared-forward.ts';
import { protocolVersion, versionMismatch } from '../../src/protocol/version.ts';
import { cabinet, entryHeaders, url as sharedURL } from '../worker/test-shared.ts';
import { inbox } from '../worker/test-socket.ts';
import { object, space, url } from '../worker/test-space.ts';

// Each Durable Object entry checks the protocol version itself: during a gradual deployment the entry Worker and the object can run
// different releases, and an object reading another release's messages would close the connection as a device defect (1007), which
// stops the device's uploads until it restarts.
// @see https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/

const versions = (target: string) => [`${target}?v=${protocolVersion + 1}`, target];
const socket = { Upgrade: 'websocket', [expiresHeader]: String(Number.MAX_SAFE_INTEGER) };

async function closeOf(response: Response) {
  if (!response.webSocket) throw new Error('Expected WebSocket upgrade response');
  return inbox(response.webSocket)();
}

test('a private space answers another protocol version with 409 for a pull and 4002 for a connection', async () => {
  const name = space();
  for (const target of versions(url)) {
    const headers = { [expiresHeader]: String(Number.MAX_SAFE_INTEGER), [spaceHeader]: name };
    const pulled = await object(name).fetch(target, { method: 'POST', headers });
    expect([pulled.status, await pulled.text()]).toEqual([409, String(protocolVersion)]);
    const connected = await object(name).fetch(target, { headers: { ...socket, [spaceHeader]: name } });
    expect(await closeOf(connected)).toEqual({ close: versionMismatch });
  }
});

test('a shared space answers a pull of another protocol version with 409', async () => {
  for (const target of versions(sharedURL)) {
    const pulled = await cabinet().fetch(target, { headers: await entryHeaders('public') });
    // The cache in front of the space must not keep answering it once the object is upgraded.
    expect([pulled.status, pulled.headers.get('Cache-Control'), await pulled.text()]).toEqual([409, 'no-store', String(protocolVersion)]);
  }
});

test('a broadcast shard closes a connection of another protocol version with 4002', async () => {
  for (const target of versions(sharedURL)) {
    const shard = env.CABINET_BROADCAST.getByName(shardName('cabinet', 0));
    const connected = await shard.fetch(target, { headers: { ...socket, ...(await entryHeaders('public')) } });
    expect(await closeOf(connected)).toEqual({ close: versionMismatch });
  }
});
