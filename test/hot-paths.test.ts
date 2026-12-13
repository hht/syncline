import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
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

  expect({ push: pushed, pull: atCloud.take().length }).toEqual({ push: 11, pull: 8 });
  expect({ push: bytes(sent), pull: bytes(chunk) }).toEqual({ push: 148, pull: 199 });
});

// On Cloudflare, RETURNING on each row of a large write of large rows multiplied its CPU time past the limit.
test('server writes and pushes write each row with no RETURNING', () => {
  const sheet = sqliteTable('sheet', { id: text().primaryKey(), note: text(), size: integer() });
  const cloud = cloudStorage('CREATE TABLE sheet (id TEXT PRIMARY KEY, note TEXT, size INTEGER)');
  const space = new Space(cloud, [sheet]);
  const base = space.head();
  const atCloud = countStatements(cloud);
  space.mutate((tx) => {
    tx.insert(sheet, { id: 's1', note: 'a', size: 1 });
    tx.upsert(sheet, { id: 's2', note: 'b', size: 2 });
    tx.update(sheet, { id: 's1', note: 'c' });
  });
  const written = space.head();
  expect(space.pull({ cookie: base }, unchunked).patch.map((change) => change.op === 'put' && change.row)).toEqual([
    { id: 's1', note: 'c', size: 1 },
    { id: 's2', note: 'b', size: 2 },
  ]);
  space.push([
    {
      client: 'c1',
      id: 1,
      changes: [
        { op: 'put', table: 'sheet', row: { id: 's3', note: 'd', size: 3 } },
        { op: 'patch', table: 'sheet', row: { id: 's1', note: 'e' } },
        { op: 'patch', table: 'sheet', row: { id: 's2', note: 'f', size: 4 } },
      ],
    },
  ]);
  expect(atCloud.take().filter((statement) => /\breturning\b/i.test(statement))).toEqual([]);
  expect(space.pull({ cookie: written }, unchunked).patch.map((change) => change.op === 'put' && change.row)).toEqual([
    { id: 's3', note: 'd', size: 3 },
    { id: 's1', note: 'e', size: 1 },
    { id: 's2', note: 'f', size: 4 },
  ]);
});
