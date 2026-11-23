import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { eraseSpace, restoreSpace } from '../../src/cloudflare/durable-object.ts';
import { eachHostile } from '../support/test-hostile.ts';
import { connect, object, online, pull, put, stamp } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// The local runtime has no point-in-time recovery, so a restore staged before the erase is checked on Cloudflare only, by a probe.

const notes = (name: string) =>
  runInDurableObject(object(name), (_: TestSpace, state) => state.storage.sql.exec('SELECT id FROM note ORDER BY id').toArray());

test('eraseSpace deletes every row and closes the connections', async () => {
  const { name, phone } = await online(1);
  phone.push(stamp);
  await phone.next();
  expect(await notes(name)).toEqual([{ id: 'n1' }]);
  await eraseSpace(env.SPACE, name);
  expect(await phone.next()).toHaveProperty('close');
  expect(await notes(name)).toEqual([]);
});

test('a device pulling with a cookie from before the erase downloads everything again, now empty', async () => {
  const { name, phone } = await online(1);
  phone.push(stamp);
  await phone.next();
  const { cookie } = await pull(name, null);
  await eraseSpace(env.SPACE, name);
  const chunk = await pull(name, cookie);
  expect(chunk.patch?.[0]).toEqual({ op: 'clear' });
  expect(chunk.patch?.filter((op) => op.op === 'put')).toEqual([]);
});

test('writes still pending on a device whose token is accepted upload again after the erase', async () => {
  const { name, cookie, phone } = await online(1);
  phone.push(stamp);
  await phone.next();
  await eraseSpace(env.SPACE, name);
  // The old cookie is not on the new history: the device downloads everything again, then reconnects.
  const tablet = await connect(name, (await pull(name, cookie)).cookie);
  await tablet.next();
  // Write 1 ran before the erase, as if its confirmation never arrived: it runs again only because the erase forgot the write IDs.
  tablet.socket.send(JSON.stringify([{ client: 'c1', id: 1, first: true, changes: [put('note', { id: 'n5', text: 'pending' })] }]));
  await tablet.next();
  expect(await notes(name)).toEqual([{ id: 'n5' }]);
});

/** A namespace whose object rejects erase with error. */
const erasing = (error: Error) => ({ getByName: () => ({ erase: () => Promise.reject(error) }) }) as never;
const reset = (message: string) => Object.assign(new Error(message), { durableObjectReset: true });

test('eraseSpace resolves only on the reset of its own erase', async () => {
  await expect(eraseSpace(erasing(reset('Space erased')), 'space')).resolves.toBeUndefined();
  // Another reset, such as a deploy, may have discarded the deletion before it was flushed.
  await expect(eraseSpace(erasing(reset('Durable Object reset because its code was updated.')), 'space')).rejects.toThrow(
    'code was updated',
  );
  await expect(eraseSpace(erasing(new Error('Network connection lost.')), 'space')).rejects.toThrow('Network connection lost');
});

/** A namespace whose objects reset as an erase or a restore does, recording the names reached. */
function resetting() {
  const names: unknown[] = [];
  const reset = (reason: string) => async () => {
    throw Object.assign(new Error(reason), { durableObjectReset: true });
  };
  const namespace = {
    getByName: (name: unknown) => names.push(name) && { erase: reset('Space erased'), restore: reset('Point-in-time recovery') },
  };
  return { names, namespace: namespace as never };
}

test('eraseSpace and restoreSpace reach the space of any non-empty name, or throw naming the name without reaching any', async () => {
  await eachHostile(['s1', ' s1', 'a\nb', 'é', 'x'.repeat(2000)], async (name) => {
    for (const call of [
      (namespace: never) => eraseSpace(namespace, name as string),
      (namespace: never) => restoreSpace(namespace, name as string, Date.now()),
    ]) {
      const { names, namespace } = resetting();
      // Escaped: a lone surrogate in the message would break the test runner's connection to workerd
      const refused = await call(namespace).then(
        () => undefined,
        (error: unknown) => JSON.stringify(String(error)),
      );
      if (typeof name === 'string' && name !== '') {
        expect(refused).toBeUndefined();
        expect(names).toEqual([name]);
      } else {
        expect(refused).toContain('space name, a non-empty string');
        expect(names).toEqual([]);
      }
    }
  });
});

test('restoreSpace takes a positive finite time, or throws naming at without reaching the space', async () => {
  await eachHostile([Date.now(), 1], async (at) => {
    const { names, namespace } = resetting();
    const refused = await restoreSpace(namespace, 's1', at as number).then(
      () => undefined,
      (error: unknown) => JSON.stringify(String(error)),
    );
    if (typeof at === 'number' && Number.isFinite(at) && at > 0) expect(refused).toBeUndefined();
    else {
      expect(refused).toContain('at must be');
      expect(names).toEqual([]);
    }
  });
});
