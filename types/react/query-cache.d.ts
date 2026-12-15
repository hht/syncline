import type { QueryClient } from '@tanstack/react-query';
import type { Syncline } from '../expo/syncline.ts';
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
/** Builds TanStack query options (cache key, fetcher, networkMode) for a local database query. */
export declare function queryOptions<T>(sync: Syncline, query: PromiseLike<T> & {
    toSQL(): {
        sql: string;
        params: unknown[];
    };
}): {
    queryKey: unknown[];
    queryFn: () => Promise<T>;
    staleTime: number;
    networkMode: "always";
};
/** Removes a database's cached queries, as when it is no longer provided. */
export declare const removeQueries: (client: QueryClient, sync: Syncline) => void;
//# sourceMappingURL=query-cache.d.ts.map