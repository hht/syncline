import { type ReactNode } from 'react';
import type { Database, Syncline } from '../expo/syncline.ts';
/**
 * Supplies a Syncline database instance to the React subtree.
 *
 * Subscribes to table mutations to invalidate dependent queries, and clears query cache on unmount or database switch.
 */
export declare function SynclineProvider({ value, children }: {
    value: Syncline | undefined;
    children?: ReactNode;
}): import("react").FunctionComponentElement<import("react").ProviderProps<{
    openShared: (sharedName: string, options: {
        schema: import("../tables/table-definitions.ts").Schema;
        url: string;
        token?: () => Promise<string>;
        userID?: string;
    }) => {
        waitForReady: () => Promise<void>;
        status: () => import("../expo/status.ts").SyncStatus;
        onStatus: (listener: (status: import("../expo/status.ts").SyncStatus) => void) => () => void;
        sync: (options?: {
            signal?: AbortSignal;
        }) => Promise<void>;
        resync: (options?: {
            signal?: AbortSignal;
            discardPending?: boolean;
        }) => Promise<void>;
        reconnect: () => void;
    } & {
        name: string;
    };
    close: () => Promise<void>;
    delete: () => Promise<void>;
    waitForReady: () => Promise<void>;
    status: () => import("../expo/status.ts").SyncStatus;
    onStatus: (listener: (status: import("../expo/status.ts").SyncStatus) => void) => () => void;
    sync: (options?: {
        signal?: AbortSignal;
    }) => Promise<void>;
    resync: (options?: {
        signal?: AbortSignal;
        discardPending?: boolean;
    }) => Promise<void>;
    reconnect: () => void;
    name: string;
    db: import("drizzle-orm/sqlite-proxy").SqliteRemoteDatabase<{
        rows: unknown[][];
    }, import("drizzle-orm").EmptyRelations>;
    write: <T>(body: (tx: Database) => Promise<T>) => Promise<T>;
    onChange: (listener: (tables: ReadonlySet<string>) => void) => () => void;
    tablesOf: (sql: string) => Promise<string[]>;
    onHeld: (listener: (writes: import("../expo/syncline.ts").Held[]) => void) => () => void;
} | undefined>>;
/**
 * One SynclinePause, as the hooks below it read it. The context provides this one object for as long as the component is mounted, so
 * changing paused renders none of them.
 */
declare class Pause {
    #private;
    constructor(outer: Pause | undefined, own: boolean);
    /** Whether this pause or one around it is paused. */
    get paused(): boolean;
    /** Sets whether this pause is paused itself. */
    set(paused: boolean): void;
    /** Calls the onResumed listeners if set has resumed this pause since the last call. */
    settle(): void;
    /** Calls listener whenever this pause or one around it resumes, leaving none of them paused; returns the unsubscribe function. */
    onResumed(listener: () => void): () => void;
}
/**
 * Pauses the useQuery hooks below it while paused is true, as for a screen another one covers: they keep their result and neither run
 * nor re-render on writes, unless an unpaused useQuery shares their query, and on resuming each runs once if a table it reads changed
 * meanwhile. A query with no result yet still runs once. A pause inside a paused one stays paused. Changing paused re-renders none of
 * them by itself.
 */
export declare function SynclinePause({ paused, children }: {
    paused: boolean;
    children?: ReactNode;
}): import("react").FunctionComponentElement<import("react").ProviderProps<Pause | undefined>>;
/** Returns the active Syncline instance from context; throws if missing. */
export declare function useSyncline(): {
    openShared: (sharedName: string, options: {
        schema: import("../tables/table-definitions.ts").Schema;
        url: string;
        token?: () => Promise<string>;
        userID?: string;
    }) => {
        waitForReady: () => Promise<void>;
        status: () => import("../expo/status.ts").SyncStatus;
        onStatus: (listener: (status: import("../expo/status.ts").SyncStatus) => void) => () => void;
        sync: (options?: {
            signal?: AbortSignal;
        }) => Promise<void>;
        resync: (options?: {
            signal?: AbortSignal;
            discardPending?: boolean;
        }) => Promise<void>;
        reconnect: () => void;
    } & {
        name: string;
    };
    close: () => Promise<void>;
    delete: () => Promise<void>;
    waitForReady: () => Promise<void>;
    status: () => import("../expo/status.ts").SyncStatus;
    onStatus: (listener: (status: import("../expo/status.ts").SyncStatus) => void) => () => void;
    sync: (options?: {
        signal?: AbortSignal;
    }) => Promise<void>;
    resync: (options?: {
        signal?: AbortSignal;
        discardPending?: boolean;
    }) => Promise<void>;
    reconnect: () => void;
    name: string;
    db: import("drizzle-orm/sqlite-proxy").SqliteRemoteDatabase<{
        rows: unknown[][];
    }, import("drizzle-orm").EmptyRelations>;
    write: <T>(body: (tx: Database) => Promise<T>) => Promise<T>;
    onChange: (listener: (tables: ReadonlySet<string>) => void) => () => void;
    tablesOf: (sql: string) => Promise<string[]>;
    onHeld: (listener: (writes: import("../expo/syncline.ts").Held[]) => void) => () => void;
};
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
export declare function useQuery<T>(build: (db: Database) => PromiseLike<T> & {
    toSQL(): {
        sql: string;
        params: unknown[];
    };
}): import("@tanstack/react-query").UseQueryResult<T, Error>;
/** Returns the current synchronization status snapshot, re-rendering on change. */
export declare function useSyncStatus(): import("../expo/status.ts").SyncStatus;
export {};
//# sourceMappingURL=index.d.ts.map