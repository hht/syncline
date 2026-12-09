/** Executes a SQL statement within a local write transaction, returning column-ordered rows. */
export type Execute = (sql: string, params: unknown[]) => unknown[][];
/**
 * Wraps an execute callback into an asynchronous Drizzle proxy, supporting synchronous native calls or asynchronous Worker messaging.
 * Execute returns no column names, so raw SQL read as objects (db.all or db.get without 'arrays') throws; db.values and
 * db.all(query, 'arrays') read it as arrays. Relational db.query is not available, as no relations are passed. The proxy has no
 * codecs of its own, so columns decode (booleans, dates, JSON) with the codecs validation decodes stored rows with.
 * @see https://github.com/drizzle-team/drizzle-orm/blob/v1.0.0-rc.6/drizzle-orm/src/sqlite-proxy/driver.ts
 */
export declare const remoteDatabase: (execute: (sql: string, params: unknown[]) => unknown[][] | Promise<unknown[][]>) => import("drizzle-orm/sqlite-proxy").SqliteRemoteDatabase<{
    rows: unknown[][];
}, import("drizzle-orm").EmptyRelations>;
//# sourceMappingURL=remote-database.d.ts.map