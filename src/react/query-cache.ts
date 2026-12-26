import { type DefaultError, hashKey, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { Syncline } from '../expo/syncline.ts';

/**
 * Maps local database queries onto the TanStack Query cache: keys isolate database instances and carry SQL and parameters.
 * Queries track dependencies at table granularity: before the first execution, table dependencies are analyzed via query plan,
 * and subsequent mutations to those tables invalidate exactly the cached queries reading them.
 * A query runs at most once at a time, so changes arriving while it runs make it run once more, not once each.
 * What this module must not know: React, or how the database executes queries.
 * @see https://github.com/powersync-ja/powersync-js/blob/main/packages/tanstack-react-query/src/hooks/usePowerSyncQueries.ts
 * @see https://tkdodo.eu/blog/using-web-sockets-with-react-query
 */

/** Root cache key prefix for local database queries, followed by database instance ID. */
const scope = 'syncline';

/**
 * ID per opened database instance to isolate cache keys across account switches. Random rather than counted, as an app may save its
 * query cache: a count starts over with the app, giving another user's database the key, and so the saved rows, of the one before.
 */
const ids = new WeakMap<Syncline, number>();

const idOf = (sync: Syncline) => {
  let id = ids.get(sync);
  if (id === undefined) {
    id = Math.random();
    ids.set(sync, id);
  }
  return id;
};

/** Cache of table names read per query SQL text within each database instance. */
const tablesBySql = new WeakMap<Syncline, Map<string, ReadonlySet<string>>>();

const known = (sync: Syncline) => {
  const tables = tablesBySql.get(sync) ?? new Map<string, ReadonlySet<string>>();
  tablesBySql.set(sync, tables);
  return tables;
};

/** Determines whether a query is affected by changed tables (considers pending analysis affected). */
const isAffected = (tables: ReadonlySet<string> | undefined, changed: ReadonlySet<string>) =>
  !tables || [...tables].some((table) => changed.has(table));

/** Per query a change cut the retries of: the failures of the fetches cut in a row, and how often it had landed by then. */
const cut = new WeakMap<Query, { failures: number; landed: number }>();

/** How often a fetch of the query ended, with rows or with an error. */
const landings = ({ state }: Query) => state.dataUpdateCount + state.errorUpdateCount;

/** Failures of the fetches changes cut since the query last landed. */
const cutFailures = (query: Query) => {
  const last = cut.get(query);
  return last?.landed === landings(query) ? last.failures : 0;
};

/**
 * The `retry` of the app's QueryClient for the query of `queryKey`, counting the failures of the fetches changes cut too: TanStack counts
 * from the start of a fetch, and each change starts another, so a query that fails while writes keep coming would never show its error.
 * @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-core/src/retryer.ts
 */
export function retryAcrossChanges(client: QueryClient, queryKey: QueryKey) {
  return (count: number, error: DefaultError) => {
    const { retry = 3, queryHash } = client.defaultQueryOptions({ queryKey });
    const query = client.getQueryCache().get(queryHash);
    const failures = count + (query ? cutFailures(query) : 0);
    const again = typeof retry === 'function' ? retry(failures, error) : retry === true || (retry !== false && failures < retry);
    // The error shows now, and a run after it, such as the user trying again, has every retry
    if (!again && query) cut.delete(query);
    return again;
  };
}

/**
 * Invalidates queries reading changed tables when notified by the database, returning an unsubscribe callback.
 *
 * Cancels the running fetches of affected queries before invalidating, as each may have read rows from before the change: TanStack
 * would merge the refetch of a query without data into its running fetch, and does not refetch a query no one observes, whose running
 * fetch would then land and clear the invalidation.
 * @see https://github.com/TanStack/query/blob/v5.104.0/packages/query-core/src/query.ts
 * @see https://github.com/TanStack/query/blob/v5.104.0/packages/query-core/src/queryClient.ts
 */
export function invalidateOnChange(client: QueryClient, sync: Syncline) {
  return sync.onChange((changed) => {
    const queryKey = [scope, idOf(sync)];
    // Chosen once: a query's tables may be found between the two calls, which would leave it cancelled and never run again.
    const affected = new Set(
      client
        .getQueryCache()
        .findAll({ queryKey, predicate: ({ queryKey: [, , sql] }) => isAffected(known(sync).get(String(sql)), changed) }),
    );
    for (const query of affected)
      if (query.state.fetchStatus !== 'idle')
        cut.set(query, { failures: cutFailures(query) + query.state.fetchFailureCount, landed: landings(query) });
    const predicate = (query: Query) => affected.has(query);
    void client.cancelQueries({ predicate }).then(() => client.invalidateQueries({ predicate }));
  });
}

/** A parameter as the cache key holds it: TanStack hashes keys as JSON, which writes both infinities as null. */
const keyed = (value: unknown) => (typeof value === 'number' && !Number.isFinite(value) ? { real: String(value) } : value);

/**
 * The names a select query's result rows hold, nested as its selection nests them, or null for other queries: two selects with the same
 * SQL may name the same columns differently. `getSelectedFields` is internal to Drizzle (its set operators compare selections with it),
 * so check it whenever the pinned Drizzle version changes.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-core/query-builders/select.ts
 */
function selectionOf(query: object): unknown {
  const { getSelectedFields } = query as { getSelectedFields?: () => Record<string, unknown> };
  if (typeof getSelectedFields !== 'function') return null;
  // Columns and SQL expressions are class instances; a plain object nests a part of the selection, such as a joined table's columns.
  // The selection is a proxy that throws when SQL without an alias is read, such as count(); reading each field's descriptor bypasses its
  // only trap, get.
  // @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/selection-proxy.ts
  const names = (fields: Record<string, unknown>): unknown[] =>
    Object.keys(fields).map((name) => {
      const field: unknown = Object.getOwnPropertyDescriptor(fields, name)?.value;
      return field !== null && Object.getPrototypeOf(field) === Object.prototype ? [name, names(field as Record<string, unknown>)] : name;
    });
  return names(getSelectedFields.call(query));
}

/** The run to start once a query's run in flight settles, which every call arriving since waits for, and settling them as it settles. */
type Next = { run: () => Promise<unknown>; settled: Promise<unknown>; settle: (outcome: Promise<unknown>) => void };

/** Per query key with a run in flight: the run to start after it, if any call arrived since. Deleted once no run is in flight. */
const gates = new Map<string, { next: Next | undefined }>();

/**
 * Runs run for the query keyed key, at most one at a time per key: a call while one is in flight waits for one run starting once that
 * one settles, shared with every call arriving until then. Without it each change a slow query sees queues one more run in the
 * database's engine, which runs one query at a time, and TanStack cancelling a superseded fetch does not stop its run, so a burst of
 * changes left the newest rows behind every run it queued.
 *
 * Laws: every call settles as a run starting after the call did, so it never sees rows older than its call; a key runs at most once at
 * a time, so a burst of changes owes at most two runs once it stops; an error rejects only the calls waiting for the run that threw.
 */
function gated(key: string, run: () => Promise<unknown>): Promise<unknown> {
  const gate = gates.get(key);
  if (gate) {
    // Calls under one key run the same SQL, parameters, and selection on one database, so the first waiting call's run serves all.
    if (!gate.next) {
      let settle: (outcome: Promise<unknown>) => void = () => undefined;
      const settled = new Promise<unknown>((resolve) => {
        settle = resolve;
      });
      gate.next = { run, settled, settle };
    }
    return gate.next.settled;
  }
  const started: { next: Next | undefined } = { next: undefined };
  gates.set(key, started);
  const start = (current: () => Promise<unknown>) => {
    const running = current();
    // Both handlers: the callers hold the outcome, and an unhandled rejection here would only repeat it
    running.then(settle, settle);
    return running;
  };
  const settle = () => {
    const { next } = started;
    started.next = undefined;
    if (next) next.settle(start(next.run));
    else gates.delete(key);
  };
  return start(run);
}

/**
 * Builds TanStack query options for a local database query: cache key, fetcher, and every option a default of the app's QueryClient
 * could set so that the query misses a change or runs without one.
 */
export function queryOptions<T>(sync: Syncline, query: PromiseLike<T> & { toSQL(): { sql: string; params: unknown[] } }) {
  const { sql, params } = query.toSQL();
  const queryKey = [scope, idOf(sync), sql, params.map(keyed), selectionOf(query)];
  return {
    queryKey,
    // Takes no argument: once TanStack's signal is read, a fetch whose observers all leave is cancelled and reverted instead of landing.
    // @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.104.0/packages/query-core/src/query.ts (removeObserver)
    queryFn: () =>
      gated(hashKey(queryKey), async () => {
        if (!known(sync).has(sql)) known(sync).set(sql, new Set(await sync.tablesOf(sql)));
        return await query;
      }) as Promise<T>,
    staleTime: Number.POSITIVE_INFINITY,
    // A change invalidates a query no one observes without running it, so mounting runs it, as it does a query that failed. True runs
    // only a query that is out of date, 'always' any.
    refetchOnMount: true,
    retryOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: false as const,
    // One would answer a query dropped from the cache with rows from before the changes since.
    // @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-persist-client-core/src/createPersister.ts (persisterFn)
    // Spread as an empty type: with exactOptionalPropertyTypes, TanStack's options take no explicit undefined.
    ...({ persister: undefined } as Record<never, never>),
    // Queries run locally without network dependency; networkMode always avoids stalling when offline.
    networkMode: 'always' as const,
  };
}

/**
 * Runs the cached query of options if its rows are invalidated, by a change while its observers were disabled or by its last run
 * failing, joining its run in flight, if any. A query without rows is left alone: it is never disabled, so the change itself ran it.
 */
export function runIfChanged(client: QueryClient, options: { queryKey: QueryKey }) {
  const query = client.getQueryCache().get(client.defaultQueryOptions(options).queryHash);
  // Not query.isStale(), which reads the result each observer computed while disabled: never stale. Not client.fetchQuery(), which turns
  // off the query's retries.
  // @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-core/src/query.ts (isStale)
  if (query?.state.isInvalidated && query.state.data !== undefined) query.fetch().catch(() => undefined); // Its observers hold the error
}

/** Removes a database's cached queries, as when it is no longer provided. */
export const removeQueries = (client: QueryClient, sync: Syncline) => client.removeQueries({ queryKey: [scope, idOf(sync)] });
