import { useQueryClient, useQuery as useTanStackQuery } from '@tanstack/react-query';
import { createContext, createElement, type ReactNode, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { Database, Syncline } from '../expo/syncline.ts';
import { invalidateOnChange, queryOptions, removeQueries } from './query-cache.ts';

/**
 * Integrates Syncline with React and TanStack Query.
 *
 * `SynclineProvider` provides the active database context, `useQuery` executes reactive live queries against the local SQLite database
 * (cached via TanStack Query and invalidated when read tables mutate), `SynclinePause` holds those queries still for a subtree no one
 * sees, and `useSyncStatus` provides reactive synchronization status.
 * What this module must not know: Storage location, sync protocol mechanics, cache key layout, or UI layout.
 */

const SynclineContext = createContext<Syncline | undefined>(undefined);

/**
 * Supplies a Syncline database instance to the React subtree.
 *
 * Subscribes to table mutations to invalidate dependent queries, and clears query cache on unmount or database switch.
 */
export function SynclineProvider({ value, children }: { value: Syncline | undefined; children?: ReactNode }) {
  const client = useQueryClient();
  useEffect(() => {
    if (!value) return;
    const unsubscribe = invalidateOnChange(client, value);
    return () => {
      unsubscribe();
      removeQueries(client, value);
    };
  }, [value, client]);
  return createElement(SynclineContext.Provider, { value }, children);
}

const PauseContext = createContext(false);

/**
 * Pauses the useQuery hooks below it while paused is true, as for a screen another one covers: they keep their result and neither run
 * nor re-render on writes, unless an unpaused useQuery shares their query, and on resuming each runs once if a table it reads changed
 * meanwhile. A query with no result yet still runs once. A pause inside a paused one stays paused.
 */
export function SynclinePause({ paused, children }: { paused: boolean; children?: ReactNode }) {
  if (typeof paused !== 'boolean') throw new TypeError('SynclinePause expects paused to be a boolean');
  const outer = useContext(PauseContext);
  return createElement(PauseContext.Provider, { value: outer || paused }, children);
}

/** Returns the active Syncline instance from context; throws if missing. */
export function useSyncline() {
  const sync = useContext(SynclineContext);
  if (!sync) throw new Error('No open Syncline instance: wrap in a SynclineProvider that provides a database');
  return sync;
}

/**
 * Executes a reactive Drizzle query against the local database.
 *
 * The query remains fresh indefinitely and re-executes only when referenced tables mutate, or when the SQL, parameters, or result field
 * names build returns change (such as a captured variable), which makes it a new query; queries alike in all three share one result.
 * build runs again only when it is another function than on the last render or the database changes, so a build that keeps its
 * identity across renders while reading a value that changes, such as a ref or Date.now(), must capture that value instead. It sets
 * TanStack's enabled itself, overriding any default the QueryClient sets.
 */
export function useQuery<T>(build: (db: Database) => PromiseLike<T> & { toSQL(): { sql: string; params: unknown[] } }) {
  const sync = useSyncline();
  const paused = useContext(PauseContext);
  // A function an inline build becomes under React Compiler changes only with the values it captures, sparing the SQL build per render.
  const options = useMemo(() => queryOptions(sync, build(sync.db)), [sync, build]);
  // Disabling instead of unsubscribing keeps the observer, so the query stays active for none of TanStack's refetches yet is never
  // collected: invalidating it only marks it stale, and re-enabling runs a stale query once.
  // @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-core/src/queryObserver.ts (shouldFetchOptionally)
  return useTanStackQuery({ ...options, enabled: (query) => !paused || query.state.data === undefined });
}

/** Returns the current synchronization status snapshot, re-rendering on change. */
export function useSyncStatus() {
  const sync = useSyncline();
  // Memoizes subscriber callback to avoid resubscribing on every render.
  const subscribe = useCallback((changed: () => void) => sync.onStatus(changed), [sync]);
  return useSyncExternalStore(subscribe, () => sync.status());
}
