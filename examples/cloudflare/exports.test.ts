import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, test, vi } from 'vitest';

// A private space exporting its notes to D1 with d1Exporter; vitest.config.ts sets the export delay to 0, so exports run right after each write.

const exported = async (space: string) =>
  (await env.EXPORTS.prepare('SELECT id, body FROM exported_note WHERE space = ? ORDER BY id').bind(space).all()).results;

/** Waits until the destination holds rows for space: exports run in an alarm after the write, not during it. */
const exportedTo = (space: string, rows: { id: string; body: string }[]) =>
  vi.waitFor(async () => expect(await exported(space)).toEqual(rows), { timeout: 10_000 });

test('a server write reaches D1 through the exporter', async () => {
  await env.USER_SPACE.getByName('user-1').addNote('n1', 'Hello');
  await exportedTo('user-1', [{ id: 'n1', body: 'Hello' }]);
});

test('after a space is rebuilt, the destination drops the rows exported before and holds the new ones', async () => {
  await env.USER_SPACE.getByName('user-3').addNote('old', 'Before the rebuild');
  await exportedTo('user-3', [{ id: 'old', body: 'Before the rebuild' }]);
  // Emptying the object's storage stands in for deleting and recreating its class: the destination keeps the old position.
  await runInDurableObject(env.USER_SPACE.getByName('user-3'), (_, state) => state.storage.deleteAll());
  await runInDurableObject(env.USER_SPACE.getByName('user-3'), (_, state) => state.abort('rebuilt')).catch(() => undefined);
  await env.USER_SPACE.getByName('user-3').addNote('new', 'After the rebuild');
  await exportedTo('user-3', [{ id: 'new', body: 'After the rebuild' }]);
});
