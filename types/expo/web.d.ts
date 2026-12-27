import { type OpenOptions, type Schema } from './syncline.ts';
export * from './public.ts';
/** Opens or creates a local database and starts synchronizing its private space. */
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
//# sourceMappingURL=web.d.ts.map