import { eq } from 'drizzle-orm';
import { useQuery, useSyncline, useSyncStatus } from 'syncline/react';
import { note, request, requestResult } from '../cloudflare/tables.ts';

// React side of the example: hooks for components below a SynclineProvider.

/** Every note, read again whenever the note table changes. */
export function useNotes() {
  return useQuery((db) => db.select().from(note));
}

/** Returns a function that adds a note to the open database. */
export function useAddNote() {
  const { write } = useSyncline();
  return (id: string, body: string) => write(async (tx) => tx.insert(note).values({ id, body }));
}

/** Returns a function that asks the cloud to rename a shared document, under a new request id such as a UUID. */
export function useRequestRename() {
  const { write } = useSyncline();
  return (id: string, documentID: string, title: string) =>
    write(async (tx) => tx.insert(request).values({ id, document_id: documentID, title }));
}

/** The cloud's answer to the request id, or none while it is on its way. */
export function useRequestResult(id: string) {
  return useQuery((db) => db.select().from(requestResult).where(eq(requestResult.id, id)));
}

/** Whether writes are still waiting to upload. */
export function useUnsynced() {
  const { pending } = useSyncStatus();
  return pending > 0;
}
