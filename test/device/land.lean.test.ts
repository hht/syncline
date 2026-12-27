import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import type { Poke } from '../../src/protocol/messages.ts';
import { Device } from '../support/test-device.ts';
import { lean } from '../support/test-lean.ts';
import { random } from '../support/test-random.ts';
import { deviceStorage } from '../support/test-storage.ts';

// Holds which rows a shard pushes a device lands to its Lean definition (Push.Device.land), whose theorem nothing_lost says that landing
// them loses no change. The definition is of a device with no download under way that heard of its own subscription: any other lands none.

const project = sqliteTable('project', { id: text().primaryKey() });
const versions = 6;
const cookieOf = (incarnation: number, version: number) => ({ version, nonce: incarnation * 100 + version });
/** Each version changes one row, named after it. */
const puts = (incarnation: number, base: number, version: number) =>
  Array.from({ length: Math.max(0, version - base) }, (_, index) => `${incarnation}-${String(base + 1 + index).padStart(2, '0')}`).map(
    (id) => ({ op: 'put', table: 'project', key: { id }, row: { id } }) as const,
  );

type Case = {
  input: { incarnation: number; cookie: number; told: number; base: number | null; version: number };
  idle: boolean;
  after: number;
};

/** A device holding every row up to its version, idle or not, told of a version with or without the rows since a base. */
async function told(pick: (count: number) => number): Promise<Case> {
  const storage = deviceStorage();
  const mirror = new Device(storage, []).shared('cabinet', [project]);
  const [incarnation, cookie] = [1 + pick(2), 1 + pick(versions)];
  const full = { base: null, cookie: cookieOf(incarnation, cookie), lmids: {}, incarnation, sub: 'mine' } as const;
  await mirror.receive({ ...full, patch: [{ op: 'clear' }, ...puts(incarnation, 0, cookie)] } as Poke);
  const doing = ['nothing', 'nothing', 'nothing', 'staging', 'pulling', 'another subscription'][pick(6)] as string;
  if (doing === 'staging') await mirror.receive({ base: full.cookie, next: 'more', incarnation, sub: 'mine', patch: [] } as never);
  const input = {
    incarnation,
    cookie,
    told: pick(4) === 0 ? 3 - incarnation : incarnation,
    base: pick(6) === 0 ? null : pick(versions),
    version: 0,
  };
  const { base } = input;
  input.version = (base ?? 0) + 1 + pick(versions);
  const at = { incarnation: input.told, sub: doing === 'another subscription' ? 'theirs' : 'mine' };
  const head = cookieOf(input.told, input.version);
  const rows = base !== null && { base: cookieOf(input.told, base), cookie: head, lmids: {}, patch: puts(input.told, base, input.version) };
  await mirror.notified(rows ? { ...rows, ...at } : { hint: head, ...at }, doing === 'pulling');
  const after = mirror.cookie()?.version as number;
  const held = storage.sql.exec('SELECT id FROM project ORDER BY id').toArray();
  expect(held).toEqual(puts(incarnation, 0, after).map(({ row }) => row));
  return { input, idle: doing === 'nothing', after };
}

test('a device lands pushed rows exactly where the Lean definition does, and then holds them all', async () => {
  const next = random(Number(process.env.SEED ?? 0));
  const cases: Case[] = [];
  for (let run = 0; run < Number(process.env.RUNS ?? 600); run += 1) cases.push(await told((count) => Math.floor(next() * count)));
  const answers = lean(
    'land',
    cases.map(({ input }) => input),
  );
  const expected = cases.map(({ input, idle }, index) => ({ input, idle, after: idle ? answers[index] : input.cookie }));
  expect(cases).toEqual(expected);
  // Those landing past their base, those an idle device leaves, and those another would land are among them
  const count = (is: (one: Case, lands: boolean) => boolean) =>
    cases.filter((one, index) => is(one, answers[index] !== one.input.cookie)).length;
  const met = {
    'past the base': count(({ idle, input }, lands) => idle && lands && input.base !== null && input.base < input.cookie),
    'left by an idle device': count(({ idle }, lands) => idle && !lands),
    'left by another': count(({ idle }, lands) => !idle && lands),
  };
  expect(Object.entries(met).filter(([, times]) => times < 50)).toEqual([]);
});
