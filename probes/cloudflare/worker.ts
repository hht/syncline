import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { eraseSpace, forward, restoreSpace, SynclineSpace } from '../../src/cloudflare/index.ts';

// Ephemeral Worker for probing platform limits (deployed by push-size.ts, kill.ts, cascade.ts, erase.ts, and returning.ts, deleted when finished): a private space.
// Tokens are formatted as '<space>.<SECRET>'; SECRET is generated at deployment time to prevent unauthorized access.

type Env = { SPACE: DurableObjectNamespace<ProbeSpace>; SECRET: string };

/** Target table for push-size and kill probes, containing only a primary key. */
const t = sqliteTable('t', { i: text().primaryKey() });
/** Parent table and child tables for cascade probes: a narrow child table without additional indexes and a wide child table with 8 indexes (referencing parent with cascade deletes). */
const parent = sqliteTable('parent', { id: text().primaryKey() });
const narrow = sqliteTable('narrow', { id: text().primaryKey(), parent_id: text().references(() => parent.id) });
const columns = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'p', 'q', 'r', 's', 'u', 'v', 'w', 'x'] as const;
const indexed = columns.slice(0, 8);
const wide = sqliteTable(
  'wide',
  {
    id: text().primaryKey(),
    parent_id: text().references(() => parent.id),
    ...Object.fromEntries(columns.map((column) => [column, text()])),
  },
  (table) => indexed.map((column) => index(`wide_${column}`).on(table[column as keyof typeof table] as never)),
);
/** Target table for push-batch and returning probes: a primary key and a text body. */
const note = sqliteTable('note', { id: text().primaryKey(), body: text() });
const schema = { t, parent, narrow, wide, note };
type Child = 'narrow' | 'wide';

/** Spins synchronously during validation when t primary key starts with 'spin' until the platform terminates DO execution with exceededCpu (used by kill.ts; loops by iteration count because Date.now does not advance synchronously in Workers). */
const spinning = {
  '~standard': {
    version: 1 as const,
    vendor: 'probe',
    validate(value: unknown) {
      let hash = 0;
      if ((value as { i: string }).i.startsWith('spin')) for (let turn = 0; turn < 1e13; turn += 1) hash = (hash * 31 + turn) | 0;
      return hash === 1 ? { issues: [{ message: 'unreachable' }] } : { value };
    },
  },
};

/** Generates a child row, padding wide table columns to 32 characters. */
const childRow = (child: Child, id: string) =>
  child === 'narrow'
    ? { id, parent_id: 'p' }
    : { id, parent_id: 'p', ...Object.fromEntries(columns.map((column) => [column, `${column}${id}`.padEnd(32, '.')])) };

/** A note row for returning.ts: a large one holds about 1,300 bytes, past the 1,002 a 4 KiB page of a WITHOUT ROWID table keeps in place. */
const noteRow = (id: string, large: boolean) => ({ id, body: id.padEnd(large ? 1300 : 150, '.') });

export class ProbeSpace extends SynclineSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, schema, { validation: new Map([[t, spinning]]) });
  }

  /** Stages a restore to `at` without restarting, leaving it staged and not yet applied, for erase.ts. */
  async stage(at: number) {
    await this.ctx.storage.onNextSessionRestoreBookmark(await this.ctx.storage.getBookmarkForTime(at));
  }

  /** Seeds parent row 'p' and child rows from index from up to from + count - 1 in batches for cascade.ts. */
  seed(child: Child, from: number, count: number) {
    this.mutate((tx) => {
      tx.upsert(parent, { id: 'p' });
      for (let n = from; n < from + count; n += 1) tx.insert(schema[child], childRow(child, String(n)));
    });
  }

  /**
   * Upserts `large` large notes, then `small` small ones, in one transaction for returning.ts: keyed by random UUIDs, or by index from
   * `from` when ordered; through a server write, or raw SQL with or without RETURNING on each row.
   */
  notes(how: 'mutate' | 'raw' | 'returning', ordered: boolean, from: number, large: number, small: number) {
    const rows = Array.from({ length: large + small }, (_, n) =>
      noteRow(ordered ? String(from + n).padStart(36, '0') : crypto.randomUUID(), n < large),
    );
    if (how === 'mutate')
      return this.mutate((tx) => {
        for (const row of rows) tx.upsert(note, row);
      });
    const returning = how === 'returning' ? ' RETURNING id' : '';
    this.ctx.storage.transactionSync(() => {
      for (const { id, body } of rows)
        this.ctx.storage.sql
          .exec(`INSERT INTO note (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body${returning}`, id, body)
          .toArray();
    });
  }
}

/** Answers a /notes request, the platform's error included, as JSON: the probe retries until it gets JSON, which would write again. */
async function notes(env: Env, get: (name: string) => string, allowed: boolean) {
  if (!allowed) return new Response(null, { status: 401 });
  const how = get('how') as 'mutate' | 'raw' | 'returning';
  try {
    await env.SPACE.getByName(get('space')).notes(
      how,
      get('ordered') === 'true',
      Number(get('from')),
      Number(get('large')),
      Number(get('small')),
    );
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
  return Response.json({ ok: true });
}

export default {
  fetch: async (request, env) => {
    const url = new URL(request.url);
    const get = (name: string) => url.searchParams.get(name) ?? '';
    const allowed = Boolean(env.SECRET) && get('secret') === env.SECRET;
    // Seeding endpoint: /seed?space=&secret=&child=&from=&count=
    if (url.pathname === '/seed') {
      if (!allowed) return new Response(null, { status: 401 });
      await env.SPACE.getByName(get('space')).seed(get('child') as Child, Number(get('from')), Number(get('count')));
      return Response.json({ ok: true, now: Date.now() });
    }
    // Notes endpoint for returning.ts: /notes?space=&secret=&how=&ordered=&from=&large=&small=
    if (url.pathname === '/notes') return notes(env, get, allowed);
    // Erase and restore endpoints for erase.ts: /erase?space=&secret=, /restore?space=&secret=&at=, and /stage?space=&secret=&at=, which
    // stages a restore without restarting it.
    if (url.pathname === '/erase' || url.pathname === '/restore' || url.pathname === '/stage') {
      if (!allowed) return new Response(null, { status: 401 });
      try {
        if (url.pathname === '/erase') await eraseSpace(env.SPACE, get('space'));
        else if (url.pathname === '/stage') await env.SPACE.getByName(get('space')).stage(Number(get('at')));
        else await restoreSpace(env.SPACE, get('space'), Number(get('at')));
      } catch (error) {
        // Reports the platform's own error, which is what the probe observes.
        return Response.json({ error: String(error), now: Date.now() }, { status: 500 });
      }
      return Response.json({ ok: true, now: Date.now() });
    }
    return forward(request, env.SPACE, async (token) => {
      const [space, secret] = token.split('.');
      // Rejects requests when SECRET is not configured or does not match.
      return space && env.SECRET && secret === env.SECRET ? { space, expiresAt: Date.now() + 3_600_000 } : undefined;
    });
  },
} satisfies ExportedHandler<Env>;
