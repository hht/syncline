import { type DefaultError, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { Syncline } from '../expo/syncline.ts';
/**
 * The options of a query whose retries go on across the changes that run it again. TanStack counts them from the start of a fetch, and
 * each change starts another, so a query failing while writes keep coming would never show its error. With the `retry` and `retryDelay`
 * of the app's QueryClient, the error shows when it would have without the changes, or later, never earlier. Unfocused, where TanStack
 * holds retries back, a change starts them afresh.
 * @see https://github.com/TanStack/query/blob/%40tanstack/query-core%405.108.6/packages/query-core/src/retryer.ts (asks retryDelay, then retry)
 */
export declare function retryingAcrossChanges<T>(client: QueryClient, options: {
    queryKey: QueryKey;
    queryFn: () => Promise<T>;
}): {
    queryFn: () => Promise<T>;
    retryDelay: (count: number, error: DefaultError) => number;
    retry: (count: number, error: DefaultError) => boolean;
};
/**
 * Invalidates queries reading changed tables when notified by the database, returning an unsubscribe callback.
 *
 * Cancels the running fetches of affected queries before invalidating, as each may have read rows from before the change: TanStack
 * would merge the refetch of a query without data into its running fetch, and does not refetch a query no one observes, whose running
 * fetch would then land and clear the invalidation.
 * @see https://github.com/TanStack/query/blob/v5.104.0/packages/query-core/src/query.ts
 * @see https://github.com/TanStack/query/blob/v5.104.0/packages/query-core/src/queryClient.ts
 */
export declare function invalidateOnChange(client: QueryClient, sync: Syncline): () => void;
/**
 * Builds TanStack query options for a local database query: cache key, fetcher, and every option a default of the app's QueryClient
 * could set so that the query misses a change or runs without one.
 */
export declare function queryOptions<T>(sync: Syncline, query: PromiseLike<T> & {
    toSQL(): {
        sql: string;
        params: unknown[];
    };
}): {
    networkMode: "always";
    queryKey: unknown[];
    queryFn: () => Promise<T>;
    staleTime: number;
    refetchOnMount: boolean;
    retryOnMount: boolean;
    refetchOnWindowFocus: boolean;
    refetchOnReconnect: boolean;
    refetchInterval: false;
};
/**
 * Runs the cached query of options if its rows are invalidated, by a change while its observers were disabled or by its last run
 * failing, joining its run in flight, if any. A query without rows is left alone: it is never disabled, so the change itself ran it.
 */
export declare function runIfChanged(client: QueryClient, options: {
    queryKey: QueryKey;
}): void;
/** Removes a database's cached queries, as when it is no longer provided. */
export declare const removeQueries: (client: QueryClient, sync: Syncline) => void;
//# sourceMappingURL=query-cache.d.ts.map