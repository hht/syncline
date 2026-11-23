import { and, eq } from 'drizzle-orm';
import type { Exporter, Transaction } from 'syncline/cloudflare';
import {
  d1Exporter,
  eraseSpace,
  forward,
  forwardShared,
  SynclineBroadcast,
  SynclineSharedEntry,
  SynclineSharedSpace,
  SynclineSpace,
  ValidationError,
} from 'syncline/cloudflare';
import { verifyToken } from './auth.ts';
import { bucketsOf, cloud, imports, shared } from './definition.ts';
import { answeredRequest, type Outcome, Rejection, requestPosition, teamMember } from './requests.ts';
import { document, note, request, requestResult, revision, section } from './tables.ts';

// Example Worker: private spaces at /sync, and one shared space at /shared.

/** A private space per user, exporting its notes to D1 and sending its requests to the shared space. */
export class UserSpace extends SynclineSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    // Tests set EXPORT_DELAY to 0 so exports run on the next alarm; deployed Workers keep the default of 60 seconds.
    const exportDelay = env.EXPORT_DELAY === undefined ? {} : { exportDelay: Number(env.EXPORT_DELAY) };
    const d1 = d1Exporter(env.EXPORTS, ctx.id, { tables: { note: 'exported_note' } });
    super(
      ctx,
      env,
      { note, request, requestResult },
      {
        cloud: { requestPosition },
        readOnly: [requestResult],
        // Exports run after the constructor, so the requests exporter can call this object's methods.
        exporters: { d1, requests: { position: async () => this.#requestsAt(), write: (chunk) => this.#sendRequests(chunk) } },
        ...exportDelay,
      },
    );
  }

  /** Where the requests exporter has got, kept in this space with the outcomes it writes back. */
  #requestsAt() {
    return this.ctx.storage.sql.exec<{ position: string }>('SELECT position FROM request_position').toArray()[0]?.position;
  }

  /**
   * Sends the chunk's requests that have no outcome yet to the shared space, then writes their outcomes and next in one server write,
   * only while the position is still from. The shared space handles each request once, so a chunk sent again, as after a crash
   * between the two, gets the outcomes it recorded the first time.
   */
  async #sendRequests({ from, next, patch }: Parameters<Exporter['write']>[0]) {
    const space = this.ctx.id.name;
    if (space === undefined) throw new Error('This space has no name to send requests under: reach it with getByName');
    const sent = patch.flatMap((op) => (op.op === 'put' && op.table === 'request' ? [op.row as typeof request.$inferSelect] : []));
    const answered = new Set(
      this.ctx.storage.sql
        .exec<{ id: string }>(
          'SELECT id FROM request_result WHERE id IN (SELECT value FROM json_each(?))',
          JSON.stringify(sent.map((r) => r.id)),
        )
        .toArray()
        .map(({ id }) => id),
    );
    const pending = sent.filter(({ id }) => !answered.has(id));
    const outcomes = pending.length === 0 ? [] : await this.env.SHARED_SPACE.getByName('shared').renameDocuments(space, pending);
    this.mutate((tx) => {
      if (tx.select().from(requestPosition).all()[0]?.position !== from) return;
      for (const outcome of outcomes) tx.upsert(requestResult, outcome);
      tx.upsert(requestPosition, { id: 1, position: next });
    });
  }

  /** Server write: adds a note to this space. */
  addNote(id: string, body: string) {
    this.mutate((tx) => tx.upsert(note, { id, body }));
  }
}

/** The shared space: the server writes here. */
export class SharedSpace extends SynclineSharedSpace<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { ...shared, cloud, broadcast: (bindings) => bindings.SHARED_BROADCAST });
  }

  /** Publishes or unpublishes a document, copying its status onto its revisions and sections in the same write. */
  setStatus(documentID: string, status: string) {
    return this.mutate((tx) => {
      tx.update(document, { id: documentID, status });
      this.#copyStatus(tx, documentID, status);
    });
  }

  /** Copies a document's status onto its revisions and sections, in the write that changes it. */
  #copyStatus(tx: Transaction, documentID: string, status: string) {
    const revisions = tx.select({ id: revision.id }).from(revision).where(eq(revision.document_id, documentID)).all();
    for (const { id } of revisions) {
      tx.update(cloud.revision, { id, status });
      for (const child of tx.select({ id: section.id }).from(section).where(eq(section.revision_id, id)).all())
        tx.update(cloud.section, { id: child.id, status });
    }
  }

  /** Adds a revision with its sections, copying the document's status onto each new row. */
  addRevision(documentID: string, id: string, number: number, sections: { id: string; body: string }[]) {
    return this.mutate((tx) => {
      const [parent] = tx.select({ status: document.status }).from(document).where(eq(document.id, documentID)).all();
      if (!parent) throw new Error(`No document ${documentID}`);
      tx.upsert(cloud.revision, { id, document_id: documentID, number, status: parent.status });
      for (const child of sections) tx.upsert(cloud.section, { ...child, revision_id: id, status: parent.status });
    });
  }

  /**
   * Imports one batch of documents sorted by id, recording the last id in the same write. Upserts make a retried batch harmless, so
   * after an error the caller asks `imported` where to continue. A document already present whose status changes copies it onto its
   * revisions and sections, as `setStatus` does.
   */
  importDocuments(job: string, rows: (typeof document.$inferInsert)[]) {
    return this.mutate((tx) => {
      for (const row of rows) {
        const [before] = tx.select({ status: document.status }).from(document).where(eq(document.id, row.id)).all();
        tx.upsert(document, row);
        if (before && before.status !== row.status) this.#copyStatus(tx, row.id, row.status);
      }
      const last = rows.at(-1);
      if (last) tx.upsert(imports, { job, after: last.id });
    });
  }

  /** Returns the id of the last document a job imported, or undefined before its first batch. */
  imported(job: string) {
    const [row] = this.ctx.storage.sql.exec<{ after: string }>('SELECT after FROM import_progress WHERE job = ?', job).toArray();
    return row?.after;
  }

  /** Replaces the teams a user is in: call it from your backend whenever the user's membership changes. */
  setTeams(userID: string, teams: string[]) {
    return this.mutate((tx) => {
      for (const { team_id } of tx.select().from(teamMember).where(eq(teamMember.user_id, userID)).all())
        if (!teams.includes(team_id)) tx.delete(teamMember, { user_id: userID, team_id });
      for (const team_id of teams) tx.insert(teamMember, { user_id: userID, team_id });
    });
  }

  /**
   * Renames documents as requests from the private space `space` ask: each request once, in its own write that records its outcome,
   * so a request sent again changes nothing; returns the outcomes of all of them. A user renames only documents of the teams
   * `team_member` holds for it.
   */
  async renameDocuments(space: string, requests: (typeof request.$inferSelect)[]): Promise<Outcome[]> {
    for (const { id, document_id, title } of requests) {
      const answeredBefore = and(eq(answeredRequest.space, space), eq(answeredRequest.id, id));
      try {
        await this.mutate((tx) => {
          if (tx.select().from(answeredRequest).where(answeredBefore).all().length > 0) return;
          // The same answer for a document of another team as for a missing one, so a request cannot tell them apart.
          const member = and(eq(teamMember.team_id, document.team_id), eq(teamMember.user_id, space));
          if (tx.select().from(document).innerJoin(teamMember, member).where(eq(document.id, document_id)).all().length === 0)
            throw new Rejection(`No document ${document_id} in your teams`);
          tx.update(document, { id: document_id, title });
          tx.insert(answeredRequest, { space, id, status: 'applied' });
        });
      } catch (error) {
        // A row the request would leave invalid refuses it: retrying would fail the same way every time.
        if (!(error instanceof Rejection || error instanceof ValidationError)) throw error;
        await this.mutate((tx) => tx.insert(answeredRequest, { space, id, status: 'rejected', reason: error.message }));
      }
    }
    const ids = JSON.stringify(requests.map((r) => r.id));
    const outcomes = 'SELECT id, status, reason FROM answered_request WHERE space = ? AND id IN (SELECT value FROM json_each(?))';
    return this.ctx.storage.sql.exec<Outcome>(outcomes, space, ids).toArray();
  }
}

/** Broadcast objects holding devices' live connections to the shared space. */
export class SharedBroadcast extends SynclineBroadcast<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, env.SHARED_SPACE);
  }
}

/** The entrypoint answering shared space downloads, behind Workers Cache. */
export class SharedEntry extends SynclineSharedEntry<Env> {
  protected shared() {
    return this.env.SHARED_SPACE;
  }
}

/**
 * Erases a user's private space and the rows it exported to D1. Call it only once `verify` refuses the user's tokens, which
 * `verifyToken` here does not: check a list of erased users in it first.
 */
export async function eraseAccount(env: Env, space: string) {
  await eraseSpace(env.USER_SPACE, space);
  // One batch, one transaction: raising the epoch fences off a chunk the space's last export may still have on its way to D1.
  await env.EXPORTS.batch([
    env.EXPORTS.prepare('UPDATE syncline_export_position SET epoch = epoch + 1 WHERE space = ?').bind(space),
    env.EXPORTS.prepare('DELETE FROM exported_note WHERE space = ?').bind(space),
  ]);
}

/** Routes private space sync to `/sync` and the shared space to `/shared`. */
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/shared') {
      const route = { entry: ctx.exports.SharedEntry, broadcast: env.SHARED_BROADCAST, space: 'shared', definition: shared };
      return forwardShared(request, route, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { buckets: bucketsOf(user), expiresAt: user.expiresAt };
      });
    }
    if (pathname === '/sync')
      return forward(request, env.USER_SPACE, async (token) => {
        const user = await verifyToken(token, env.TOKEN_SECRET);
        return user && { space: user.id, expiresAt: user.expiresAt };
      });
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
