import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { CloudStorage } from '../../src/sqlite/storage.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { bindings, bound } from '../support/test-bindings.ts';
import { item, itemRow, problems, readBack, valueTables } from '../support/test-values.ts';
import { object, space } from '../worker/test-space.ts';

// Server writes on Durable Object SQL: values read back as written, or the write throws, including text starting with U+FEFF.
// Bound values follow {@link bindings}.

test('server writes on Durable Object SQL: values read back unchanged, or the write throws', async () => {
  await runInDurableObject(object(space()), async (_, state) => {
    const storage = state.storage as unknown as CloudStorage;
    defineTables(storage, valueTables);
    const cloud = new Space(storage, valueTables);
    const db = drizzle(state.storage);
    await fc.assert(
      fc.asyncProperty(itemRow, async (row) => {
        db.delete(item).run();
        let error: string | undefined;
        try {
          cloud.mutate((tx) => tx.insert(item, row as typeof item.$inferInsert));
        } catch (thrown) {
          error = thrown instanceof Error ? thrown.message : String(thrown);
        }
        const reasons = problems(row);
        expect(error === undefined, `error: ${error}; expected reasons: ${reasons.join(', ')}`).toBe(reasons.length === 0);
        expect(db.select().from(item).all()).toEqual(error === undefined ? [readBack(row)] : []);
      }),
      { numRuns: 100 },
    );
    expect(storage.sql.exec('SELECT ? AS value', '\uFEFFa').toArray()).toEqual([{ value: '\uFEFFa' }]);
  });
});

test('Durable Object SQL binds a number as a real, bytes as a blob, and other values as their text, which the cloud test double copies', async () => {
  await runInDurableObject(object(space()), async (_, state) => {
    const exec = (query: string, ...values: unknown[]) => state.storage.sql.exec(query, ...(values as SqlStorageValue[]));
    expect(bindings.map(([value]) => bound(exec, value))).toEqual(bindings.map(([, read]) => read));
  });
});
