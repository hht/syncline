import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, test, vi } from 'vitest';
import { pull, tokenFor } from './client.ts';
import { request } from './tables.ts';

// Devices asking the shared space to rename a document through their private space; vitest.config.ts sets the export delay to 0.

const shared = () => env.SHARED_SPACE.getByName('shared');
const user = (id: string) => ({ id, admin: true, teams: [] as string[], level: 1 });

/** Inserts a request into the user's private space, as the user's device uploads it. */
const ask = (userID: string, row: typeof request.$inferInsert) =>
  runInDurableObject(env.USER_SPACE.getByName(userID), (space) =>
    // biome-ignore lint/complexity/useLiteralKeys: mutate is protected, and this test stands in for the device's upload
    space['mutate']((tx) => tx.insert(request, row)),
  );

/** Waits until the user's private space holds outcomes, the rows the user's device downloads. */
const outcomesOf = (userID: string, outcomes: Record<string, unknown>[]) =>
  vi.waitFor(
    async () =>
      expect(
        await runInDurableObject(env.USER_SPACE.getByName(userID), (_, state) =>
          state.storage.sql.exec('SELECT id, status, reason FROM request_result ORDER BY id').toArray(),
        ),
      ).toEqual(outcomes),
    { timeout: 10_000 },
  );

const titleOf = async (documentID: string) =>
  (await pull(await tokenFor(user('reader')))).rows.document?.find((row) => row.id === documentID)?.title;

test('a request a device inserts renames a document of its team, and its outcome returns to the private space', async () => {
  await shared().importDocuments('requests', [{ id: 'r-d1', team_id: 'team-r1', level: 1, status: 'draft', title: 'Before' }]);
  await shared().setTeams('asker-1', ['team-r1']);
  await ask('asker-1', { id: 'q1', document_id: 'r-d1', title: 'After' });
  await outcomesOf('asker-1', [{ id: 'q1', status: 'applied', reason: null }]);
  expect(await titleOf('r-d1')).toBe('After');
});

test('a request for a document of another team is rejected as one for a missing document, and changes nothing', async () => {
  await shared().importDocuments('others', [{ id: 'r-d2', team_id: 'team-r2', level: 1, status: 'draft', title: 'Theirs' }]);
  await shared().setTeams('asker-2', ['team-elsewhere']);
  await ask('asker-2', { id: 'q2a', document_id: 'r-d2', title: 'Mine now' });
  await ask('asker-2', { id: 'q2b', document_id: 'missing', title: 'Anything' });
  await outcomesOf('asker-2', [
    { id: 'q2a', status: 'rejected', reason: 'No document r-d2 in your teams' },
    { id: 'q2b', status: 'rejected', reason: 'No document missing in your teams' },
  ]);
  expect(await titleOf('r-d2')).toBe('Theirs');
});

test('a request sent again, as after a crash before its outcome was written back, gets its recorded outcome and changes nothing', async () => {
  await shared().importDocuments('again', [{ id: 'r-d3', team_id: 'team-r3', level: 1, status: 'draft', title: 'First' }]);
  await shared().setTeams('asker-3', ['team-r3']);
  const once = { id: 'q3', document_id: 'r-d3', title: 'Renamed' };
  expect(await shared().renameDocuments('asker-3', [once])).toEqual([{ id: 'q3', status: 'applied', reason: null }]);
  await shared().importDocuments('again', [{ id: 'r-d3', team_id: 'team-r3', level: 1, status: 'draft', title: 'Changed since' }]);
  // The private space never received the outcome, so its exporter sends the request again.
  await ask('asker-3', once);
  await outcomesOf('asker-3', [{ id: 'q3', status: 'applied', reason: null }]);
  expect(await titleOf('r-d3')).toBe('Changed since');
});

test('a user taken out of a team can no longer rename its documents', async () => {
  await shared().importDocuments('left', [{ id: 'r-d4', team_id: 'team-r4', level: 1, status: 'draft', title: 'Kept' }]);
  await shared().setTeams('asker-4', ['team-r4', 'team-other']);
  await shared().setTeams('asker-4', ['team-other']);
  expect(await shared().renameDocuments('asker-4', [{ id: 'q4', document_id: 'r-d4', title: 'Taken' }])).toEqual([
    { id: 'q4', status: 'rejected', reason: 'No document r-d4 in your teams' },
  ]);
  expect(await titleOf('r-d4')).toBe('Kept');
});

test('a request whose values the shared space refuses is rejected with the reason rather than retried forever', async () => {
  await shared().importDocuments('invalid', [{ id: 'r-d5', team_id: 'team-r5', level: 1, status: 'draft', title: 'Valid' }]);
  await shared().setTeams('asker-5', ['team-r5']);
  const [outcome] = await shared().renameDocuments('asker-5', [{ id: 'q5', document_id: 'r-d5', title: 'Lone \uD800' }]);
  expect(outcome).toMatchObject({ id: 'q5', status: 'rejected' });
  expect(outcome?.reason).toContain('lone surrogate');
  expect(await titleOf('r-d5')).toBe('Valid');
});
