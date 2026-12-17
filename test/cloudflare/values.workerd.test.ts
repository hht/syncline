import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import fc from 'fast-check';
import { expect, test } from 'vitest';
import { Space } from '../../src/cloud/space.ts';
import type { CloudStorage } from '../../src/sqlite/storage.ts';
import { defineTables } from '../../src/tables/table-definitions.ts';
import { bindings, bound } from '../support/test-bindings.ts';
import { item, itemRow, problems, readBack, valueTables } from '../support/test-values.ts';
import { object, space } from '../worker/test-space.ts';

// Server writes on Durable Object SQL: values read back as written, or the write throws, including text starting with U+FEFF and a key
// holding a NUL.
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
    // A written row is recorded under the key the write gave, so a key must be stored as given, a NUL in it included.
    db.delete(item).run();
    const { patch } = cloud.mutate((tx) => tx.insert(item, { id: 'a\0b' }));
    expect([patch.map((change) => ('key' in change ? change.key : change)), db.select({ id: item.id }).from(item).all()]).toEqual([
      [{ id: 'a\0b' }],
      [{ id: 'a\0b' }],
    ]);
  });
});

test('Durable Object SQL binds a number as a real, bytes as a blob, and other values as their text, which the cloud test double copies', async () => {
  await runInDurableObject(object(space()), async (_, state) => {
    const exec = (query: string, ...values: unknown[]) => state.storage.sql.exec(query, ...(values as SqlStorageValue[]));
    expect(bindings.map(([value]) => bound(exec, value))).toEqual(bindings.map(([, read]) => read));
  });
});

// Validation scans JSON text outside its strings with a regular expression, whose backtracking over one long string could exhaust the
// stack before the 1,900,000-byte row limit.
test('a JSON value holding one string near the row limit passes validation in the Workers runtime', async () => {
  const doc = sqliteTable('doc', { id: text().primaryKey(), body: text({ mode: 'json' }) });
  await runInDurableObject(object(space()), async (_, state) => {
    const storage = state.storage as unknown as CloudStorage;
    defineTables(storage, [doc]);
    // The row's synced columns: the key d1 and the JSON text {"text":"x…"}, 1,900,000 bytes in all.
    const body = { text: 'x'.repeat(1_900_000 - 'd1'.length - '{"text":""}'.length) };
    const cloud = new Space(storage, [doc]);
    cloud.mutate((tx) => tx.insert(doc, { id: 'd1', body }));
    expect(drizzle(state.storage).select().from(doc).all()).toEqual([{ id: 'd1', body }]);
    // One byte more, which Durable Object SQL stores, is refused by the row limit
    expect(() => cloud.mutate((tx) => tx.insert(doc, { id: 'd3', body: { text: `${body.text}x` } }))).toThrow(
      'synced columns total 1900001 bytes, exceeding 1900000',
    );
    // The same validation refuses nesting past SQLite's 1000 levels, so the value above was scanned
    let deep: unknown = 1;
    for (let level = 0; level < 1001; level += 1) deep = [deep];
    expect(() => cloud.mutate((tx) => tx.insert(doc, { id: 'd2', body: deep }))).toThrow('must be valid JSON');
  });
});
