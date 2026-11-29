import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { SynclineSharedSpace } from '../../src/cloudflare/index.ts';
import { object } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// A server write that a shard never answers, which takes 10 seconds.

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });

test('a server write returns once a shard has not answered for 10 s, reporting it as timed out', async () => {
  const name = 'timeout';
  await env.CABINET_BROADCAST.getByName(`${name}#0`).hangNext(1);
  await runInDurableObject(object(name), async (_: TestSpace, state) => {
    const failed: unknown[] = [];
    const space = new (class extends SynclineSharedSpace<Env> {
      publish = () => this.mutate((tx) => tx.upsert(project, { id: 'z4', status: 'a' }));
    })(state, env, {
      schema: { project },
      rules: { all: { project: {} } },
      broadcast: (bindings: Env) => bindings.CABINET_BROADCAST,
      onEvent: (event) => {
        if (event.type === 'notice.failed') failed.push(event);
      },
    });
    const started = Date.now();
    await space.publish();
    expect([Date.now() - started >= 9_900, failed]).toEqual([
      true,
      [{ type: 'notice.failed', shard: `${name}#0`, reason: 'Error: Shard timed out after 10s' }],
    ]);
    await state.storage.deleteAlarm();
  });
  // Resets the object to drop the call still waiting on the shard.
  await expect(runInDurableObject(object(name), (_, state) => state.abort('Reset'))).rejects.toThrow();
});
