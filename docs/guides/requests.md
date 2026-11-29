# Requests from devices

English | [简体中文](zh-CN/requests.md)

Devices cannot write a shared space. To let a user change shared data, the device inserts a request into its private space. An exporter sends new requests to the shared space, which applies or rejects each one once. The outcome then returns to the device in the private space.

Requests wait with the device's other writes while it is offline. When the app is online and needs an answer at once, call an endpoint of your own Worker that calls a method of the shared space instead.

This guide follows the [example Worker](../../examples/cloudflare), where a request renames a shared document of one of the user's teams. It builds on [Shared spaces](shared-spaces.md) and [Exports](exports.md).

## 1. The tables

Two synced tables of the private space: the device inserts requests, and the cloud writes their outcomes.

```ts
/** A device's request that the cloud rename a shared document: devices insert it and never change it. */
export const request = sqliteTable('request', { id: text().primaryKey(), document_id: text().notNull(), title: text().notNull() });

/** The cloud's answer to a request, under the request's id: devices only read it. */
export const requestResult = sqliteTable('request_result', { id: text().primaryKey(), status: text().notNull(), reason: text() });
```

Declare both in the app's schema, and `requestResult` as read-only in the private space, so devices cannot overwrite an outcome.

Each space keeps a cloud-only table besides:

```ts
/** Private space, cloud only: how far the requests exporter has got, in one row. */
export const requestPosition = sqliteTable('request_position', { id: integer().primaryKey(), position: text().notNull() });

/** Shared space, cloud only: every request it handled, by private space, with its outcome. */
export const answeredRequest = sqliteTable(
  'answered_request',
  { space: text().notNull(), id: text().notNull(), status: text().notNull(), reason: text() },
  (table) => [primaryKey({ columns: [table.space, table.id] })],
);
```

## 2. The shared space checks and applies each request once

The shared space learns only the private space's name, the user your `verify` returned, not the claims of the user's token. Keep what it needs to check a request in its own cloud-only table:

```ts
/** Shared space, cloud only: the teams each user is in, kept in step by your backend, as tokens carry them only to devices. */
export const teamMember = sqliteTable('team_member', { user_id: text().notNull(), team_id: text().notNull() }, (table) => [
  primaryKey({ columns: [table.user_id, table.team_id] }),
]);
```

Your backend replaces a user's teams whenever they change, so a user taken out of a team loses its rights at once. Send each user's changes one at a time, as two sent together can arrive in either order:

```ts
  setTeams(userID: string, teams: string[]) {
    return this.mutate((tx) => {
      for (const { team_id } of tx.select().from(teamMember).where(eq(teamMember.user_id, userID)).all())
        if (!teams.includes(team_id)) tx.delete(teamMember, { user_id: userID, team_id });
      for (const team_id of teams) tx.insert(teamMember, { user_id: userID, team_id });
    });
  }
```

Add a method to the shared space. Each request runs in its own write, which also records its outcome, so a request sent again changes nothing:

```ts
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
```

- Throw `Rejection` for every refusal the request itself decides, such as a missing or forbidden document. A `ValidationError`, from the space's `validation` or its checks of values, refuses the request too: the row the request would write breaks a rule, possibly in a column the request did not set. The write rolls back, and a second write records the reason.
- Any other error fails the call, and the export retries it with backoff. Keep these for passing faults: the user's later requests wait behind it.
- Answer a forbidden document as a missing one, so a request cannot learn what exists.

## 3. The private space sends its requests

Add an exporter to the private space. Create it in the space's constructor, so it can call the space's methods:

```ts
        cloud: { requestPosition },
        readOnly: [requestResult],
        // Exports run after the constructor, so the requests exporter can call this object's methods.
        exporters: { d1, requests: { position: async () => this.#requestsAt(), write: (chunk) => this.#sendRequests(chunk) } },
```

Its `write` sends the requests that have no outcome yet, then writes their outcomes and the new position in one server write:

```ts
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
```

If the object stops between the two calls, a later export sends the same requests again, and the shared space returns the outcomes it recorded.

## 4. The app

Insert a request under a new id, such as a UUID, and read its outcome:

```ts
  return (id: string, documentID: string, title: string) =>
    write(async (tx) => tx.insert(request).values({ id, document_id: documentID, title }));
```

```ts
export function useRequestResult(id: string) {
  return useQuery((db) => db.select().from(requestResult).where(eq(requestResult.id, id)));
}
```

## Timing and limits

- A request reaches the shared space with the space's exports, about 60 seconds after it uploads (`exportDelay`), and later while that exporter backs off after failures, up to an hour. `exportDelay` applies to every exporter of the space.
- Requests have no guaranteed order, even one user's: a full export sends rows in key order. Make each request stand on its own.
- Insert a request and never change it. An exporter sends a row's current values, so a change before it is sent changes the request, and deleting it before then cancels it.
- The private and the shared space sync separately: the outcome can reach the device before the shared change does.
- Keep the rows of `answered_request`. A request can come back without its outcome, after `restoreSpace` on the private space or from a device that uploads it again, and the shared space would then apply it again.
- To remove old requests, delete each with its outcome in one server write of the private space. A request kept without its outcome is sent again by the next full export.
- `restoreSpace` on the shared space rolls its changes back while the private spaces keep the outcomes.
- After `eraseSpace`, delete the user's rows of `answered_request` and `team_member` in the shared space yourself.
- Each batch of outcomes is a write of the private space, so every exporter of the space runs once more.
