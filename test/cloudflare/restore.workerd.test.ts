import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, test, vi } from 'vitest';
import { restoreSpace } from '../../src/cloudflare/durable-object.ts';
import { object, online, put } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// The local runtime has no point-in-time recovery: the bookmark calls are replaced on the object's storage to reach the restart.

/** Whether the device's connection stays open: an empty batch it sends gets no close frame. */
async function stillOpen(phone: Awaited<ReturnType<typeof online>>['phone']) {
  phone.socket.send(JSON.stringify([]));
  return (await Promise.race([phone.next(), new Promise((resolve) => setTimeout(() => resolve('still open'), 200))])) === 'still open';
}

test('rejects when the runtime lacks point-in-time recovery, without restarting the object, leaving connections open', async () => {
  const { name, phone } = await online(1);
  await expect(restoreSpace(env.SPACE, name, Date.now() - 60_000)).rejects.toThrow(/point-in-time|bookmark/i);
  expect(await stillOpen(phone)).toBe(true);
});

/** Replaces the bookmark calls of the object's storage: staging records the bookmark, or throws `refusal` when given. */
const stage = (name: string, refusal?: string) =>
  runInDurableObject(object(name), (_: TestSpace, state) => {
    const staged: string[] = [];
    Object.assign(state.storage, {
      getBookmarkForTime: async (at: number) => `bookmark ${at}`,
      onNextSessionRestoreBookmark: async (bookmark: string) => {
        if (refusal !== undefined) throw new Error(refusal);
        staged.push(bookmark);
      },
    });
    return staged;
  });

test('restoreSpace stages the restore and restarts the object in one call: connections close, and mutations from them are refused', async () => {
  const { name, phone } = await online(1);
  await stage(name);
  await restoreSpace(env.SPACE, name, 1_000);
  expect(await phone.next()).toHaveProperty('close');
  phone.push({ id: 1, changes: [put('note', { id: 'n1', text: 'from old connection' })] });
  const notes = await runInDurableObject(object(name), (_: TestSpace, state) => state.storage.sql.exec('SELECT id FROM note').toArray());
  expect(notes).toEqual([]);
});

test('a restore staged earlier and never applied makes restoreSpace restart the object, applying it, and reject so the next call restores', async () => {
  const { name, phone } = await online(1);
  await stage(name, 'A restore has already been scheduled for the next session');
  await expect(restoreSpace(env.SPACE, name, 1_000)).rejects.toThrow('a restore staged earlier applied instead');
  expect(await phone.next()).toHaveProperty('close');
});

test('a refusal to stage other than a restore staged earlier rejects without restarting the object, leaving connections open', async () => {
  const { name, phone } = await online(1);
  await stage(name, 'Storage unavailable');
  await expect(restoreSpace(env.SPACE, name, 1_000)).rejects.toThrow('Storage unavailable');
  expect(await stillOpen(phone)).toBe(true);
});

/** A namespace whose object rejects its restore with error. */
const restoring = (error: Error) => ({ getByName: () => ({ restore: () => Promise.reject(error) }) }) as never;

test('restoreSpace resolves only on the reset its restore causes, and rejects when the call may not have reached the object', async () => {
  const reset = (message: string) => Object.assign(new Error(message), { durableObjectReset: true });
  await expect(restoreSpace(restoring(reset('Point-in-time recovery to 1000')), 'space', 1_000)).resolves.toBeUndefined();
  await expect(restoreSpace(restoring(reset('Point-in-time recovery to 2000')), 'space', 1_000)).rejects.toThrow('to 2000');
  await expect(restoreSpace(restoring(reset('Deployed')), 'space', 1_000)).rejects.toThrow('Deployed');
  await expect(restoreSpace(restoring(new Error('Network connection lost.')), 'space', 1_000)).rejects.toThrow('Network connection lost');
});

// Each call restores to its own time: a call whose bookmark is still on its way when another call's restore restarts the object never
// staged its own, so it rejects, and calling again restores to its time.
test('of two restores at once to different times, the one whose restore did not apply rejects', async () => {
  const { name } = await online(1);
  const asked: number[] = [];
  const staged = await runInDurableObject(object(name), (_: TestSpace, state) => {
    const staged: string[] = [];
    Object.assign(state.storage, {
      // The bookmark for the later time never arrives: the other call restarts the object first.
      getBookmarkForTime: (at: number) =>
        asked.push(at) && at === 2_000.5 ? new Promise(() => undefined) : Promise.resolve(`bookmark ${at}`),
      onNextSessionRestoreBookmark: async (bookmark: string) => void staged.push(bookmark),
    });
    return staged;
  });
  const later = restoreSpace(env.SPACE, name, 2_000.5).then(() => 'resolved', String);
  await vi.waitFor(() => expect(asked).toEqual([2_000.5]));
  await restoreSpace(env.SPACE, name, 1_000.25);
  expect([staged, await later]).toEqual([['bookmark 1000.25'], 'Error: Point-in-time recovery to 1000.25']);
});
