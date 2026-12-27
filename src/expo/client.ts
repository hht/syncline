import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { notifyAll, report } from '../listeners.ts';
import { deviceDefinitions } from '../tables/device-definitions.ts';
import { ValidationError, Validator } from '../tables/validation.ts';
import { deserializeError, deserializeStatus } from './errors.ts';
import { opening, sharing, tokenAnswer } from './opening.ts';
import type { Delivered } from './shell.ts';
import { offline, type SyncStatus } from './status.ts';
import type { Channel, Held, LocalDatabase, OpenOptions, Schema } from './syncline.ts';

/**
 * Drives the client-side synchronization interface identically across iOS, Android, and web.
 * Forwards calls to engine; emits changes, held writes, and status to subscribers; resolves tokens and validates writes;
 * and marshals parameters/results via JSON (Uint8Array for BLOBs, explicit infinities, NaN refused).
 * What this module must not know: Host platform implementation, storage location, or internal sync protocol mechanics.
 */

/** Call sent to the engine (core input plus open and close operations). */
export type Call = { type: string } & Record<string, unknown>;

/** Messages emitted by the engine: core instructions and unrecoverable failures (crashed core thread or Worker error). */
export type Received = Delivered | { type: 'broken'; message: string };

type Reply = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/**
 * Encodes a parameter as JSON: Uint8Array to a byte array, infinities to explicit objects; undefined binds NULL, as in a JSON array.
 * Throws on NaN, which neither JSON nor SQLite holds (JSON writes it as null, SQLite binds it as NULL): a write would silently store
 * NULL and a read would match NULL. Drizzle maps an invalid Date to NaN.
 * Throws on other values: a caller's array or object would bind as the byte array or infinity its JSON stands for, a bigint cannot be sent.
 * @see https://github.com/sqlite/sqlite/blob/version-3.54.1/src/vdbemem.c#L1092-L1098
 */
export function encode(value: unknown) {
  if (value instanceof Uint8Array) return Array.from(value);
  if (typeof value === 'number') {
    if (Number.isNaN(value)) throw new Error('Parameter is NaN, which JSON and SQLite store as null (an invalid Date maps to NaN)');
    return Number.isFinite(value) ? value : { real: String(value) };
  }
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return value;
  throw new Error(
    `Parameter must be a number, text, a boolean, null, or a Uint8Array: got ${Object.prototype.toString.call(value).slice(8, -1)}`,
  );
}

/** Decodes result rows: byte arrays to Uint8Array, and infinities from their explicit objects. */
export const decodeRows = (rows: unknown[][]) =>
  rows.map((row) =>
    row.map((value) =>
      Array.isArray(value) ? Uint8Array.from(value) : value instanceof Object ? Number((value as { real: string }).real) : value,
    ),
  );

/** In-memory state tracked per sync channel: status snapshot (initialized to connecting), subscriber callbacks, and token getter. */
type Space = { status: SyncStatus; listeners: Set<(status: SyncStatus) => void>; token: () => Promise<string> };

const connecting = (): SyncStatus => ({
  ...offline,
  connecting: true,
  pending: 0,
  hasSynced: false,
  downloadError: undefined,
  uploadError: undefined,
  updateNeeded: false,
});

/** Adds listener to set and returns an unsubscribe callback. */
const subscribe =
  <L>(listeners: Set<L>) =>
  (listener: L) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

/**
 * Starts a call and awaits its reply, unless `signal` has already aborted: then, as with `fetch`, the call never starts. Aborting later
 * rejects at once without waiting for the engine, which still completes a call it received.
 */
export function abortable(start: () => Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const reply = start();
  if (!signal) return reply.then(() => undefined);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    reply.then(() => resolve(), reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Executes a local write transaction spanning begin, execute statements, and commit/rollback.
 * Rolls back and rethrows if body throws; ignores rollback error if local database was closed concurrently.
 */
export async function localWrite<T>(write: number, call: (call: Call, id?: number) => Promise<unknown>, body: () => Promise<T>) {
  await call({ type: 'begin' }, write);
  let result: T;
  try {
    result = await body();
  } catch (error) {
    await call({ type: 'end', write, commit: false }).catch(() => undefined);
    throw error;
  }
  await call({ type: 'end', write, commit: true });
  return result;
}

/** Fetches token for a sync channel and sends token response, relaying thrown errors to core. */
export function answerToken(token: () => Promise<string>, request: number, send: (call: Call) => void) {
  new Promise<unknown>((resolve) => resolve(token())).then(
    (value) => send({ type: 'token', request, ...tokenAnswer(value) }),
    (error: unknown) => send({ type: 'token', request, error: error instanceof Error ? error.message : String(error) }),
  );
}

/**
 * Validates mutated rows against Standard Schema definitions and returns validation result.
 * Returns schema violations as invalid issues; catches other errors (schema throws or returns Promise) and forwards message to rollback.
 */
export function validated(validator: Validator, rows: { table: string; row: Record<string, unknown> }[]) {
  try {
    for (const { table, row } of rows) validator.checkSchema(table, row);
    return {};
  } catch (error) {
    if (error instanceof ValidationError) return { invalid: { table: error.table, issues: error.issues } };
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export class Client {
  readonly #send: (call: Call) => void;
  readonly #validator: Validator;
  readonly #replies = new Map<number, Reply>();
  readonly #spaces = new Map<string, Space>();
  readonly #changes = new Set<(tables: ReadonlySet<string>) => void>();
  readonly #held = new Set<(writes: Held[]) => void>();
  #next = 0;
  /** Cause of unrecoverable host failure: subsequent calls reject with this error. */
  #broken: Error | undefined;
  /** Promise resolving when initial open operation completes, awaited by space channels. */
  #opened: Promise<unknown> = Promise.resolve();
  #closing: Promise<void> | undefined;

  readonly #options: OpenOptions<Schema>;
  readonly #opening: ReturnType<typeof opening>;

  constructor(send: (call: Call) => void, options: OpenOptions<Schema>) {
    this.#send = send;
    this.#options = options;
    // Before anything reads the options, so an option of the wrong type throws naming it
    this.#opening = opening(options);
    this.#validator = new Validator(Object.values(options.schema), options.validation, Object.values(options.localOnly ?? {}));
  }

  /**
   * Opens local database and initializes private space synchronization.
   * On open failure (such as pending writes from another account), marks downloadError across space channels; subsequent operations fail.
   */
  open(platform: Record<string, unknown> = {}) {
    const { url, token } = this.#options;
    this.#opened = this.call({ type: 'open', ...platform, options: this.#opening });
    return this.channel('', url, token);
  }

  /** Settles with the open call: rejects with the reason the database could not open (e.g. PendingWritesError). */
  get opening() {
    return this.#opened;
  }

  /** Dispatches call to engine and awaits reply, deserializing structured errors. */
  call<T>(call: Call, id = this.#id()): Promise<T> {
    if (this.#broken) return Promise.reject(this.#broken);
    return new Promise<T>((resolve, reject) => {
      this.#replies.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#send({ ...call, id });
    });
  }

  #id() {
    this.#next += 1;
    return this.#next;
  }

  /** Dispatches received messages to handlers; subscriber errors report via notifyAll and schema errors return to core. */
  receive(received: Received[]) {
    for (const message of received) this.#receive(message);
  }

  #receive(message: Received) {
    switch (message.type) {
      case 'reply': {
        const reply = this.#replies.get(message.id);
        this.#replies.delete(message.id);
        if (message.error === undefined) return reply?.resolve(message.value);
        return reply?.reject(deserializeError(message.error));
      }
      case 'changed':
        return notifyAll(this.#changes, new Set(message.tables));
      case 'held':
        return notifyAll(this.#held, message.writes as Held[]);
      case 'status':
        return this.#report(message.channel, deserializeStatus(message.status));
      case 'report':
        return report(deserializeError(message.error));
      case 'warn':
        return console.warn(message.message);
      case 'token':
        // Always found: the core asks tokens only for connected channels, which #spaces recorded first, and #spaces only grows
        // Not sent once the engine broke or closed while the app fetched the token: a call would start a new one
        return answerToken((this.#spaces.get(message.channel) as Space).token, message.request, (call) => this.#broken || this.#send(call));
      case 'validate':
        return this.#send({ type: 'validated', write: message.write, ...validated(this.#validator, message.rows) });
      case 'broken':
        return this.broken(new Error(message.message));
    }
  }

  /** Marks engine broken: rejects pending calls, sets downloadError across spaces, and rejects subsequent calls. */
  broken(error: Error) {
    this.#broken = error;
    for (const reply of this.#replies.values()) reply.reject(error);
    this.#replies.clear();
    for (const channel of this.#spaces.keys()) this.failed(channel, error);
  }

  /**
   * Closes the database: issues close call once and returns shared promise.
   * On completion, rejects subsequent and in-flight calls with "Local database is closed" and invokes closed callback.
   * Treats engine failure as completed close since resources are released.
   */
  close(call: Call, closed: () => void) {
    this.#closing ??= this.call<void>(call)
      .catch((error: unknown) => {
        if (error !== this.#broken) throw error;
      })
      .finally(() => {
        this.#broken = new Error('Local database is closed');
        for (const reply of this.#replies.values()) reply.reject(this.#broken);
        this.#replies.clear();
        closed();
      });
    return this.#closing;
  }

  /** Records open failure for a channel as downloadError in its status snapshot. */
  failed(channel: string, error: Error) {
    const space = this.#spaces.get(channel);
    // Always found: callers pass channels taken from #spaces, which only grows
    if (space) this.#report(channel, { ...space.status, connecting: false, downloadError: error });
  }

  #report(channel: string, status: SyncStatus) {
    const space = this.#spaces.get(channel);
    // Always found: the core reports status only for channels connected after #spaces recorded them, and #spaces only grows
    if (!space) return;
    space.status = status;
    notifyAll(space.listeners, status);
  }

  /** Local database interface forwarding queries and writes to engine. */
  readonly local: LocalDatabase = {
    query: async (sql, params) => decodeRows(await this.call<unknown[][]>({ type: 'query', sql, params: params.map(encode) })),
    tablesOf: (sql) => this.call<string[]>({ type: 'tablesOf', sql }),
    write: (body) => {
      const write = this.#id();
      return localWrite(
        write,
        (call, id) => this.call(call, id),
        () =>
          body(async (sql, params) =>
            decodeRows(await this.call<unknown[][]>({ type: 'execute', write, sql, params: params.map(encode) })),
          ),
      );
    },
    onChange: subscribe(this.#changes),
    onHeld: subscribe(this.#held),
  };

  /** Initializes shared space synchronization. */
  readonly share = (name: string, options: { schema: Schema; url: string; token: () => Promise<string>; userID?: string | undefined }) =>
    this.channel(name, options.url, options.token, { tables: sharing(name, options), userID: options.userID });

  /** Initializes synchronization for a channel after database open finishes; records errors as downloadError. */
  channel(
    name: string,
    url: string,
    token: () => Promise<string>,
    shared?: { tables: SQLiteTable[]; userID: string | undefined },
  ): Channel {
    const space: Space = { status: connecting(), listeners: new Set(), token };
    this.#spaces.set(name, space);
    const share = shared && {
      type: 'shared',
      name,
      tables: deviceDefinitions(shared.tables),
      ...(shared.userID !== undefined && { owner: shared.userID }),
    };
    // The shared call goes out at once, queued behind open: queries issued after it then run after a user switch cleared the rows.
    // Calls on the space wait for it to connect (the core rejects them before connect) and fail with the reason it could not.
    const { allowCleartext, uploadDelay } = this.#options;
    // Only the private space uploads writes
    const delay = !shared && uploadDelay !== undefined && { uploadDelay };
    const connected = Promise.all([this.#opened, share && this.call(share)])
      .then(() => this.call({ type: 'connect', channel: name, url, ...(allowCleartext && { allowCleartext: true }), ...delay }))
      .then(() => this.#send({ type: 'start', channel: name }));
    connected.catch((error: Error) => this.failed(name, error));
    // A call aborted while the space still connects is not sent: aborting resync({ discardPending: true }) keeps the pending writes.
    const after = <T>(call: Call, signal?: AbortSignal) =>
      connected.then(() => {
        signal?.throwIfAborted();
        return this.call<T>(call);
      });
    return {
      waitForReady: () => connected,
      status: () => space.status,
      onStatus: subscribe(space.listeners),
      sync: (options) => abortable(() => after({ type: 'sync', channel: name }, options?.signal), options?.signal),
      resync: (options) =>
        abortable(
          () => after({ type: 'resync', channel: name, discardPending: options?.discardPending ?? false }, options?.signal),
          options?.signal,
        ),
      // No-op on closed database or engine crash; failure state is reflected in sync status.
      reconnect: () => void after({ type: 'reconnect', channel: name }).catch(() => undefined),
    };
  }
}
