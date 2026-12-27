import { type OpenOptions, type Schema } from './syncline.ts';
export * from './public.ts';
/**
 * Opens or creates a local database and starts synchronizing its private space.
 *
 * Closes an instance a background syncOnce task opened first, so these options take effect; throws if already open in the foreground
 * under the same name.
 */
export declare function openSyncline<S extends Schema>(options: OpenOptions<S>): {
    openShared: (sharedName: string, options: {
        schema: Schema;
        url: string;
        token?: () => Promise<string>;
        userID?: string;
    }) => {
        waitForReady: () => Promise<void>;
        status: () => import("./status.ts").SyncStatus;
        onStatus: (listener: (status: import("./status.ts").SyncStatus) => void) => () => void;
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
    status: () => import("./status.ts").SyncStatus;
    onStatus: (listener: (status: import("./status.ts").SyncStatus) => void) => () => void;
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
    write: <T>(body: (tx: import("./syncline.ts").Database) => Promise<T>) => Promise<T>;
    onChange: (listener: (tables: ReadonlySet<string>) => void) => () => void;
    tablesOf: (sql: string) => Promise<string[]>;
    onHeld: (listener: (writes: import("./syncline.ts").Held[]) => void) => () => void;
};
/**
 * Synchronizes once during a brief background execution window when awakened by an OS background task.
 *
 * Connects, pushes pending writes, and pulls up to head. Reuses an already-open database in this process if the app remains in memory
 * in the background without closing it; otherwise opens it, syncs, and closes cleanly without leaving idle connections or timers.
 * If the user opens the app during sync, the foreground closes this instance and opens its own, and this resolves. Aborts via signal or failure close
 * opened databases; on iOS background time expiration the app is suspended immediately, which may preclude graceful closure.
 * Synchronizes only the private space. Preserves pending writes regardless of discardPending: switching users while pending writes
 * remain rejects with PendingWritesError for resolution in the foreground.
 */
export declare function syncOnce<S extends Schema>({ discardPending: _, ...options }: OpenOptions<S>, settings?: {
    signal?: AbortSignal;
}): Promise<void>;
//# sourceMappingURL=native.d.ts.map