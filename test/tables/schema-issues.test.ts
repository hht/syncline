import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { StandardSchema } from '../../src/tables/validation.ts';
import { Device } from '../support/test-device.ts';
import { eachHostile } from '../support/test-hostile.ts';
import { write } from '../support/test-schema.ts';
import { deviceStorage } from '../support/test-storage.ts';

// What a Standard Schema returns or throws is integrator code, and its issues travel as JSON to the device core. A value JSON cannot
// serialize (a BigInt, a cycle, a throwing toJSON or getter), or a thrown value whose text cannot be read, failed after the core began
// waiting for the answer, and every later call of the database waited behind it.

const note = sqliteTable('note', { id: text().primaryKey(), title: text().notNull() });

/** A device whose schema answers a row titled "bad" with what answer returns, and passes every other row. */
function setup() {
  let answer: () => unknown = () => undefined;
  const schema: StandardSchema = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => ((value as { title: string }).title === 'bad' ? (answer() as never) : { value }),
    },
  };
  const device = new Device(deviceStorage('CREATE TABLE note (id TEXT PRIMARY KEY, title TEXT)'), [note], {
    validation: new Map([[note, schema]]),
  });
  let count = 0;
  /** Writes a bad row answered by next, then a good row, which runs only if the first write settled; returns what the first threw. */
  return async (next: () => unknown) => {
    answer = next;
    count += 1;
    const error = await write(device, (tx) => tx.insert(note).values({ id: `b${count}`, title: 'bad' })).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );
    await write(device, (tx) => tx.insert(note).values({ id: `g${count}`, title: 'good' }));
    return error;
  };
}

test('a Standard Schema issue whose message or path segment is of another type rejects the write, and later writes run', async () => {
  const outcome = setup();
  const refused = 'Standard Schema for table note';
  await eachHostile(['message', 'é'], async (message) => {
    const error = await outcome(() => ({ issues: [{ message }] }));
    expect(error).toBeInstanceOf(Error);
    if (typeof message !== 'string') expect(error?.message).toMatch(refused);
    else if (message.isWellFormed()) expect(error).toMatchObject({ issues: [{ path: [], message }] });
  });
  await eachHostile(['title', Symbol('tag'), { key: 'title' }, { key: 1n }], async (segment) => {
    const error = await outcome(() => ({ issues: [{ message: 'invalid', path: [segment] }] }));
    expect(error).toBeInstanceOf(Error);
    const key = typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment;
    if (typeof key === 'symbol') expect(error).toMatchObject({ issues: [{ path: [String(key)] }] });
    // JSON has no negative zero
    else if (typeof key === 'number' && Number.isFinite(key)) expect(error).toMatchObject({ issues: [{ path: [key === 0 ? 0 : key] }] });
    else if (typeof key !== 'string') expect(error?.message).toMatch(refused);
    else if (key.isWellFormed()) expect(error).toMatchObject({ issues: [{ path: [key] }] });
  });
  await eachHostile([['title']], async (path) => {
    const error = await outcome(() => ({ issues: [{ message: 'invalid', path }] }));
    expect(error).toBeInstanceOf(Error);
    if (path === undefined) expect(error).toMatchObject({ issues: [{ path: [] }] });
    else if (!Array.isArray(path)) expect(error?.message).toMatch(refused);
  });
});

// The result and its issues settle the write either way: no issues pass it, and anything else refuses it.
test('whatever a Standard Schema returns or throws settles the write, and later writes run', async () => {
  const outcome = setup();
  // A thenable fails instanceof Promise, yet is just as asynchronous
  const thenable = Object.fromEntries([['then', () => undefined]]);
  await eachHostile([{ issues: 1n }, thenable], async (result) => {
    const error = await outcome(() => result);
    const passes = result !== null && result !== undefined && typeof (result as { then?: unknown }).then !== 'function';
    if (passes && !(result as { issues?: unknown }).issues) expect(error).toBeUndefined();
    else expect(error).toBeInstanceOf(Error);
  });
  expect((await outcome(() => thenable))?.message).toMatch('returned a Promise');
  await eachHostile([{ message: 'm' }, 1n], async (issues) => {
    const error = await outcome(() => ({ issues }));
    if (issues) expect(error).toBeInstanceOf(Error);
    else expect(error).toBeUndefined();
  });
  const unreadable = Object.create(null);
  const thrown = Object.defineProperty(new Error(), 'message', {
    get: () => {
      throw unreadable;
    },
  });
  for (const value of [unreadable, thrown]) {
    const error = await outcome(() => {
      throw value;
    });
    expect(error?.message).toBe('Integrator code threw a value that cannot be read as text');
  }
});
