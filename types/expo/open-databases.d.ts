/**
 * Coordinates single-instance ownership of open local databases within a process between foreground and background tasks.
 *
 * Opening the same database twice would create two independent device sync state machines competing for the same file.
 * When a background task wakes up while the database is already open, syncOnce shares that open instance without closing it.
 * If the user opens the app while syncOnce is running, foreground closes the background instance and opens its own, so its options
 * (token, schema, userID, validation) always take effect; the superseded syncOnce resolves.
 * Used only on mobile (web has no background tasks).
 * What this module must not know: How databases are opened or how sync proceeds internally.
 */
type Database = {
    sync(options?: {
        signal?: AbortSignal;
    }): Promise<void>;
    close(): Promise<void>;
};
export declare class OpenDatabases<D extends Database> {
    #private;
    /**
     * Opens database in foreground, closing an instance a background syncOnce opened.
     *
     * Throws if already open in the foreground. The caller must call closed as soon as close is invoked on the created instance.
     */
    open(name: string, create: () => D): D;
    /** Marks a database closed as soon as close is initiated without waiting for completion, so it is no longer considered open. */
    closed(name: string, database: D): void;
    /**
     * Runs single sync pass in background task, reusing open instance if present or opening temporary instance and closing on completion.
     * Resolves without syncing further if the foreground closes the instance to open its own, which syncs from then on.
     */
    syncOnce(name: string, create: () => D, options?: {
        signal?: AbortSignal;
    }): Promise<void>;
}
export {};
//# sourceMappingURL=open-databases.d.ts.map