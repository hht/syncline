import { useQueryClient, useQuery as useTanStackQuery } from '@tanstack/react-query';
import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Database, Syncline } from '../expo/syncline.ts';
import { invalidateOnChange, queryOptions, removeQueries, retryAcrossChanges, runIfChanged } from './query-cache.ts';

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

/**
 * One SynclinePause, as the hooks below it read it. The context provides this one object for as long as the component is mounted, so
 * changing paused renders none of them.
 */
class Pause {
  readonly #outer: Pause | undefined;
  #own: boolean;
  #resuming = false;
  readonly #resumed = new Set<() => void>();

  constructor(outer: Pause | undefined, own: boolean) {
    this.#outer = outer;
    this.#own = own;
  }

  /** Whether this pause or one around it is paused. */
  get paused(): boolean {
    return this.#own || this.#outer?.paused === true;
  }

  /** Sets whether this pause is paused itself. */
  set(paused: boolean) {
    this.#resuming ||= this.#own && !paused;
    this.#own = paused;
  }

  /** Calls the onResumed listeners if set has resumed this pause since the last call. */
  settle() {
    if (!this.#resuming) return;
    this.#resuming = false;
    for (const listener of this.#resumed) listener();
  }

  /** Calls listener whenever this pause or one around it resumes, leaving none of them paused; returns the unsubscribe function. */
  onResumed(listener: () => void): () => void {
    const resumed = () => {
      if (!this.paused) listener();
    };
    this.#resumed.add(resumed);
    const unsubscribe = this.#outer?.onResumed(resumed);
    return () => {
      this.#resumed.delete(resumed);
      unsubscribe?.();
    };
  }
}

const PauseContext = createContext<Pause | undefined>(undefined);

/**
 * Pauses the useQuery hooks below it while paused is true, as for a screen another one covers: they keep their result and neither run
 * nor re-render on writes, unless an unpaused useQuery shares their query, and on resuming each runs once if a table it reads changed
 * meanwhile. A query with no result yet still runs once. A pause inside a paused one stays paused. Changing paused re-renders none of
 * them by itself.
 */
export function SynclinePause({ paused, children }: { paused: boolean; children?: ReactNode }) {
  if (typeof paused !== 'boolean') throw new TypeError('SynclinePause expects paused to be a boolean');
  const outer = useContext(PauseContext);
  const [pause] = useState(() => new Pause(outer, paused));
  // React runs every layout effect of a commit before its passive effects, so a query runs only once all pauses the commit changed are
  // set, and after the useQuery hooks below, whose effects precede this one's, listen with the query they rendered last.
  useLayoutEffect(() => pause.set(paused), [pause, paused]);
  useEffect(() => pause.settle());
  return createElement(PauseContext.Provider, { value: pause }, children);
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
 * TanStack's enabled, staleTime, networkMode, retryOnMount, persister, and refetch options itself, overriding any default the
 * QueryClient sets.
 */
export function useQuery<T>(build: (db: Database) => PromiseLike<T> & { toSQL(): { sql: string; params: unknown[] } }) {
  const sync = useSyncline();
  const client = useQueryClient();
  const pause = useContext(PauseContext);
  // A function an inline build becomes under React Compiler changes only with the values it captures, sparing the SQL build per render.
  const options = useMemo(() => {
    const own = queryOptions(sync, build(sync.db));
    return { ...own, retry: retryAcrossChanges(client, own.queryKey) };
  }, [client, sync, build]);
  // TanStack does not notice resuming: nothing renders, and in a later render the old and the new enabled read the same pause.
  useEffect(() => pause?.onResumed(() => runIfChanged(client, options)), [pause, client, options]);
  // Disabling instead of unsubscribing keeps the observer, so the query stays active for none of TanStack's refetches yet is never
  // collected: invalidating it only marks it stale. TanStack calls enabled each time it decides whether to fetch, so it reads the
  // pause as it is then.
  // @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-core/src/query.ts (isActive)
  return useTanStackQuery({ ...options, enabled: (query) => pause?.paused !== true || query.state.data === undefined });
}

/** Returns the current synchronization status snapshot, re-rendering on change. */
export function useSyncStatus() {
  const sync = useSyncline();
  // Memoizes subscriber callback to avoid resubscribing on every render.
  const subscribe = useCallback((changed: () => void) => sync.onStatus(changed), [sync]);
  return useSyncExternalStore(subscribe, () => sync.status());
}
