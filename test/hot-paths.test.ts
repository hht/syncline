import { expect, test } from 'vitest';
import { Space } from '../src/cloud/space.ts';
import { Device } from './support/test-device.ts';
import { createWorkbook, pulled, tables, unchunked, workbook, write } from './support/test-schema.ts';
import { cloudStorage, countStatements, deviceStorage } from './support/test-storage.ts';

// Cloud hot-path costs: processing a pushed client mutation, and pulling an incremental chunk one version behind, in statements executed
// and message bytes. If any hot path does extra work or sends more, the numbers here change and surface during review.

/** UTF-8 bytes of a message as JSON, each random nonce at its widest (53 bits) so the count does not vary between runs. */
const bytes = (message: unknown) =>
  new TextEncoder().encode(JSON.stringify(message, (key, value) => (key === 'nonce' ? Number.MAX_SAFE_INTEGER : value))).length;

test('single-row client mutation costs the expected statements and bytes across push and incremental pull', async () => {
  const cloud = cloudStorage(createWorkbook);
  const space = new Space(cloud, tables);
  const install = async () => {
    const device = new Device(deviceStorage(createWorkbook), tables);
    await device.private.receive(pulled(space, device));
    return device;
  };
  const phone = await install();
  const laptop = await install();
  const atCloud = countStatements(cloud);

  await write(phone, (tx) => tx.insert(workbook).values({ id: 'w1', note: 'stamp' }));
  const sent = phone.private.pending();
  space.push(sent);
  const pushed = atCloud.take().length;
  const chunk = space.pull(laptop.private.pullRequest(), unchunked);

  expect({ push: pushed, pull: atCloud.take().length }).toEqual({ push: 9, pull: 8 });
  expect({ push: bytes(sent), pull: bytes(chunk) }).toEqual({ push: 148, pull: 199 });
});
