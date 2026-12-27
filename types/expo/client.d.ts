import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Validator } from '../tables/validation.ts';
import type { Delivered } from './shell.ts';
import type { Channel, LocalDatabase, OpenOptions, Schema } from './syncline.ts';
/**
 * Drives the client-side synchronization interface identically across iOS, Android, and web.
 * Forwards calls to engine; emits changes, held writes, and status to subscribers; resolves tokens and validates writes;
 * and marshals parameters/results via JSON (Uint8Array for BLOBs, explicit infinities, NaN refused).
 * What this module must not know: Host platform implementation, storage location, or internal sync protocol mechanics.
 */
/** Call sent to the engine (core input plus open and close operations). */
export type Call = {
    type: string;
} & Record<string, unknown>;
/** Messages emitted by the engine: core instructions and unrecoverable failures (crashed core thread or Worker error). */
export type Received = Delivered | {
    type: 'broken';
    message: string;
};
/**
 * Encodes a parameter as JSON: Uint8Array to a byte array, infinities to explicit objects; undefined binds NULL, as in a JSON array.
 * Throws on NaN, which neither JSON nor SQLite holds (JSON writes it as null, SQLite binds it as NULL): a write would silently store
 * NULL and a read would match NULL. Drizzle maps an invalid Date to NaN.
 * Throws on other values: a caller's array or object would bind as the byte array or infinity its JSON stands for, a bigint cannot be sent.
 * @see https://github.com/sqlite/sqlite/blob/version-3.54.1/src/vdbemem.c#L1092-L1098
 */
export declare function encode(value: unknown): string | number | boolean | number[] | {
    real: string;
} | null | undefined;
/** Decodes result rows: byte arrays to Uint8Array, and infinities from their explicit objects. */
export declare const decodeRows: (rows: unknown[][]) => unknown[][];
/**
 * Starts a call and awaits its reply, unless `signal` has already aborted: then, as with `fetch`, the call never starts. Aborting later
 * rejects at once without waiting for the engine, which still completes a call it received.
 */
export declare function abortable(start: () => Promise<unknown>, signal?: AbortSignal): Promise<void>;
/**
 * Executes a local write transaction spanning begin, execute statements, and commit/rollback.
 * Rolls back and rethrows if body throws; ignores rollback error if local database was closed concurrently.
 */
export declare function localWrite<T>(write: number, call: (call: Call, id?: number) => Promise<unknown>, body: () => Promise<T>): Promise<T>;
/** Fetches token for a sync channel and sends token response, relaying thrown errors to core. */
export declare function answerToken(token: () => Promise<string>, request: number, send: (call: Call) => void): void;
/**
 * Validates mutated rows against Standard Schema definitions and returns validation result.
 * Returns schema violations as invalid issues; catches other errors (schema throws or returns Promise) and forwards message to rollback.
 */
export declare function validated(validator: Validator, rows: {
    table: string;
    row: Record<string, unknown>;
}[]): {
    invalid?: never;
    error?: never;
} | {
    invalid: {
        table: string;
        issues: import("../tables/validation.ts").Issue[];
    };
    error?: never;
} | {
    error: string;
    invalid?: never;
};
export declare class Client {
    #private;
    constructor(send: (call: Call) => void, options: OpenOptions<Schema>);
    /**
     * Opens local database and initializes private space synchronization.
     * On open failure (such as pending writes from another account), marks downloadError across space channels; subsequent operations fail.
     */
    open(platform?: Record<string, unknown>): Channel;
    /** Settles with the open call: rejects with the reason the database could not open (e.g. PendingWritesError). */
    get opening(): Promise<unknown>;
    /** Dispatches call to engine and awaits reply, deserializing structured errors. */
    call<T>(call: Call, id?: number): Promise<T>;
    /** Dispatches received messages to handlers; subscriber errors report via notifyAll and schema errors return to core. */
    receive(received: Received[]): void;
    /** Marks engine broken: rejects pending calls, sets downloadError across spaces, and rejects subsequent calls. */
    broken(error: Error): void;
    /**
     * Closes the database: issues close call once and returns shared promise.
     * On completion, rejects subsequent and in-flight calls with "Local database is closed" and invokes closed callback.
     * Treats engine failure as completed close since resources are released.
     */
    close(call: Call, closed: () => void): Promise<void>;
    /** Records open failure for a channel as downloadError in its status snapshot. */
    failed(channel: string, error: Error): void;
    /** Local database interface forwarding queries and writes to engine. */
    readonly local: LocalDatabase;
    /** Initializes shared space synchronization. */
    readonly share: (name: string, options: {
        schema: Schema;
        url: string;
        token: () => Promise<string>;
        userID?: string | undefined;
    }) => Channel;
    /** Initializes synchronization for a channel after database open finishes; records errors as downloadError. */
    channel(name: string, url: string, token: () => Promise<string>, shared?: {
        tables: SQLiteTable[];
        userID: string | undefined;
    }): Channel;
}
//# sourceMappingURL=client.d.ts.map