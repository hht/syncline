import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { d1Exporter } from 'syncline/cloudflare';
import { expect, test, vi } from 'vitest';
import { eraseAccount } from './worker.ts';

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

test('erasing an account deletes its exported rows, and a chunk its last export still had on the way writes nothing', async () => {
  await env.USER_SPACE.getByName('user-4').addNote('n1', 'Before the erase');
  await exportedTo('user-4', [{ id: 'n1', body: 'Before the erase' }]);
  // An export run that started before the erase, its chunk not yet written.
  const late = d1Exporter(env.EXPORTS, env.USER_SPACE.idFromName('user-4'), { tables: { note: 'exported_note' } });
  const from = await late.position();
  await eraseAccount(env, 'user-4');
  expect(await exported('user-4')).toEqual([]);
  const chunk = [{ op: 'put' as const, table: 'note', key: { id: 'n1' }, row: { id: 'n1', body: 'Before the erase' } }];
  await expect(late.write({ from, next: 'late', reset: false, patch: chunk })).rejects.toThrow('claimed');
  expect(await exported('user-4')).toEqual([]);
});
