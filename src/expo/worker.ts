import initWasm, { type Database, Files } from '../../rust/target/web/syncline_wasm.js';
import wasmUrl from '../../rust/target/web/syncline_wasm_bg.wasm';
import type { Received } from './client.ts';
import { serializeError } from './errors.ts';
import { Shell } from './shell.ts';

/**
 * Hosts synchronization in a dedicated web Worker.
 *
 * Runs the Rust core compiled to WebAssembly alongside the networking and timer shell (Shell). The main page thread only issues calls and
 * receives replies and notifications, offloading all sync operations. Database files are stored in OPFS (exclusive access: {@link Files}).
 * A single Worker serves the entire page: sequential database opens sequence in order. Each open is tagged with a unique instance counter;
 * calls matching the active instance are handled, while calls from closed instances reject with "Local database is closed" without
 * touching the new database. Open and close lifecycles are managed in this layer; other calls are forwarded to the core.
 * What this module must not know: How the page uses the data or table business logic.
 */

/** Message from page: call tagged with instance ID (core inputs plus open and close). */
export type HostMessage = { instance: number; call: { type: string; id?: number } & Record<string, unknown> };
/** Message to page: batched replies/notifications for an instance, unhandled errors serialized from the Worker, or a core panic. */
export type WorkerMessage =
  | { instance: number; received: Received[] }
  | { type: 'error' | 'broken'; error: ReturnType<typeof serializeError> };

const post = (message: WorkerMessage) => self.postMessage(message);

/**
 * Reports an unhandled error to the page; a WebAssembly trap is a Rust panic, after which the core is unusable, so the page discards
 * this Worker (as native hosts deliver broken on panic). Other errors are only reported.
 */
const unhandled = (error: unknown) =>
  post({ type: error instanceof WebAssembly.RuntimeError ? 'broken' : 'error', error: serializeError(error) });

/**
 * Forwards unhandled errors to the page.
 *
 * Unhandled Worker errors trigger error on the page Worker object, causing the page to treat the Worker as crashed; preventing default
 * and posting them allows normal reporting. Unhandled promise rejections do not propagate to the page by default and are likewise
 * forwarded.
 * @see https://html.spec.whatwg.org/multipage/webappapis.html#report-an-exception
 * @see https://html.spec.whatwg.org/multipage/webappapis.html#unhandled-promise-rejections
 */
function forwardErrors() {
  self.addEventListener('error', (event) => {
    event.preventDefault();
    unhandled(event.error ?? event.message);
  });
  self.addEventListener('unhandledrejection', (event) => {
    event.preventDefault();
    unhandled(event.reason);
  });
}

/**
 * Loads wasm and mounts OPFS, waiting while another Worker holds the files as SQLite's OPFS VFS does: after a reload, the previous
 * page's Worker holds them until its current task ends. Rejects if another tab keeps holding them.
 * SQLite waits 300 ms times the attempt number between 6 attempts (4.5 s in all); 8 attempts wait 8.4 s, since Chromium (Edge 157)
 * ends a busy previous Worker up to 5.2 s after the new one starts.
 * @see https://github.com/sqlite/sqlite/blob/version-3.51.0/ext/wasm/api/sqlite3-opfs-async-proxy.js#L293-L316
 */
async function load() {
  await initWasm({ module_or_path: wasmUrl });
  for (let attempt = 1; ; attempt++) {
    try {
      return await Files.install();
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('NoModificationAllowedError'))) throw error;
      if (attempt === 8)
        throw new Error('Local database is open in another tab: web supports only one tab at a time; close other tabs and reload');
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
}

/** Open database state. */
type Opened = { instance: number; name: string; db: Database; shell: Shell };

/**
 * Formats core errors: wasm initialization errors serialize core failure JSON. Other text may start with a brace too, and is serialized as
 * any other error: a parse error thrown here would leave the call without a reply.
 */
const failureOf = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('{'))
    try {
      return JSON.parse(message);
    } catch {
      return serializeError(error);
    }
  return serializeError(error);
};

forwardErrors();
/** Mounted OPFS files; a failed mount is dropped so the next open or delete mounts again (the other tab may have closed since). */
let files: Promise<Files> | undefined;
const mounted = () =>
  (files ??= load().catch((error: unknown) => {
    files = undefined;
    throw error;
  }));
let open: Opened | undefined;

/** Closes the active database: stops sync and closes sockets, timers, and the database; the tab keeps holding the database files. */
function closeOpen() {
  if (!open) return;
  open.shell.send({ type: 'close' });
  open.shell.close();
  open.db.free();
  open = undefined;
}

/** Opens database: closes any active unclosed database first, rejecting subsequent calls to prevent dangling sync state. */
async function openLibrary(instance: number, name: string, options: unknown) {
  closeOpen();
  const db = (await mounted()).open(name);
  const host = { randomUUID: () => crypto.randomUUID(), random: Math.random };
  let instructions: string;
  try {
    instructions = db.open(JSON.stringify(options), host, Date.now());
  } catch (error) {
    // A trap leaves the Rust value borrowed, so freeing it would throw and mask the trap; the page discards this Worker instead.
    if (!(error instanceof WebAssembly.RuntimeError)) db.free();
    throw error;
  }
  const shell = new Shell(db, {}, (received) => post({ instance, received }));
  open = { instance, name, db, shell };
  return () => shell.begin(instructions);
}

/** Closes database instance, optionally removing database file when requested. */
async function closeLibrary(instance: number, name: string, remove: boolean) {
  if (open?.instance === instance) closeOpen();
  if (!remove) return;
  if (open?.name === name) throw new Error(`Local database ${name} is still open from another session: close it before deleting`);
  (await mounted()).remove(name);
}

async function handle(instance: number, call: HostMessage['call']) {
  // Replies go only to calls with ids (the page sends open and close as calls awaiting replies), so the 0 never goes out
  const reply = (error?: unknown) =>
    post({ instance, received: [{ type: 'reply', id: call.id ?? 0, ...(error !== undefined && { error: failureOf(error) }) }] });
  try {
    if (call.type === 'open' || call.type === 'close') {
      // Replies to open call first, then executes buffered opening instructions (issues and space statuses follow reply).
      const begin =
        call.type === 'open'
          ? await openLibrary(instance, call.name as string, call.options)
          : await closeLibrary(instance, call.name as string, call.remove === true);
      reply();
      begin?.();
    } else if (open?.instance === instance) open.shell.send(call);
    else if (call.id !== undefined) reply(new Error('Local database is closed'));
  } catch (error) {
    // The page waits for a reply to every call with an id, and a write waiting on one blocks every later read and write.
    if (error instanceof WebAssembly.RuntimeError || call.id === undefined) throw error;
    reply(error);
  }
}

/** Serializes open, close, and core calls sequentially in arrival order; unhandled errors report to the page while processing continues. */
let queue = Promise.resolve();
self.onmessage = ({ data: { instance, call } }: MessageEvent<HostMessage>) => {
  queue = queue.then(() => handle(instance, call)).catch(unhandled);
};
