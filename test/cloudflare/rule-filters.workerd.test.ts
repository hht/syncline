import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { expect, test } from 'vitest';
import { Buckets } from '../../src/cloud/buckets.ts';
import { SynclineSharedSpace } from '../../src/cloudflare/index.ts';
import { refusal } from '../support/test-hostile.ts';
import { object } from '../worker/test-space.ts';
import type { TestSpace } from '../worker/test-worker.ts';

// A bucket rule's filter may name columns through its table, as every query running it reads the table under its own name. The start
// checks a new filter by renaming the table aside, which parses every view and trigger: one no longer resolving refuses it, a documented
// limit.

const project = sqliteTable('project', { id: text().primaryKey(), status: text().notNull() });
const rules = { all: { project: { where: `project.status = 'a' AND "project"."id" IS NOT NULL` } } };

test('a filter naming columns through their table starts, whether its table holds rows or not; a view no longer resolving refuses it', () =>
  runInDurableObject(object('rule-filters'), async (_: TestSpace, state) => {
    const broadcast = (bindings: Env) => bindings.CABINET_BROADCAST;
    const start = () => refusal(() => new SynclineSharedSpace(state, env, { schema: { project }, rules, broadcast } as never));
    const [index] = new Buckets([project], rules).indexes('project');
    expect(await start()).toBeUndefined();
    // Tried again once its index is gone and the table holds a row.
    state.storage.sql.exec(`DROP INDEX "${index?.name}"; INSERT INTO project VALUES ('p1', 'a')`);
    expect(await start()).toBeUndefined();
    expect(state.storage.sql.exec('SELECT * FROM project').toArray()).toEqual([{ id: 'p1', status: 'a' }]);
    state.storage.sql.exec('CREATE TABLE gone (x); CREATE VIEW report AS SELECT x FROM gone; DROP TABLE gone');
    expect(await start()).toMatch('error in view report: no such table: main.gone');
    await state.storage.deleteAlarm();
  }));
