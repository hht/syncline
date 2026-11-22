import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// Devices asking for a shared write: a device inserts a request into its private space, an exporter of the private space sends new
// requests to the shared space, which handles each once, and the outcome returns to the device in the private space.

/** Private space, cloud only: how far the requests exporter has got, in one row. */
export const requestPosition = sqliteTable('request_position', { id: integer().primaryKey(), position: text().notNull() });

/** Shared space, cloud only: every request it handled, by private space, with its outcome. */
export const answeredRequest = sqliteTable(
  'answered_request',
  { space: text().notNull(), id: text().notNull(), status: text().notNull(), reason: text() },
  (table) => [primaryKey({ columns: [table.space, table.id] })],
);

/** Shared space, cloud only: the teams each user is in, kept in step by your backend, as tokens carry them only to devices. */
export const teamMember = sqliteTable('team_member', { user_id: text().notNull(), team_id: text().notNull() }, (table) => [
  primaryKey({ columns: [table.user_id, table.team_id] }),
]);

/** A request's outcome: applied, or rejected with a reason. */
export type Outcome = { id: string; status: 'applied' | 'rejected'; reason: string | null };

/** Thrown in a shared write to refuse a request, which is then recorded as rejected; any other error fails the export, which retries. */
export class Rejection extends Error {}
