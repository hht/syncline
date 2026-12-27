import { boundedText, frameBytes, framesType, unframe } from '../protocol/frames.ts';
import type { SerializedError, SerializedStatus } from './errors.ts';

/**
 * Drives network I/O, timers, and message dispatch around the Rust core.
 *
 * Used in the web Worker and tests (the same responsibilities are handled by native Rust threads on mobile). Dispatches inputs to the core
 * via `control`, translates emitted instructions into WebSocket operations, HTTP requests, and timers, and forwards notifications (replies,
 * changed tables, held writes, sync status, reported errors, token requests, and write validations) upward, each core batch at once so a
 * reply arrives with the status and changes of the same step, as native hosts deliver them. Incoming token and validation responses are
 * passed back in via `send`.
 * The core performs no network I/O or timing; this layer does not know sync rules. WebSockets, HTTP requests, and timers use numeric IDs
 * assigned by the core.
 * Events arriving while executing instructions are queued in `#inbox` and processed after the current batch finishes, preserving
 * instruction ordering.
 * HTTP requests time out after inactivity (transport-level timeout handled here; see {@link stallWatch}).
 * What this module must not know: Sync protocol rules or page usage patterns.
 * @see https://github.com/powersync-ja/powersync-sqlite-core/blob/v0.5.4/crates/core/src/sync/interface.rs
 */

/** Event passed to the core (`Input`). */
export type Input = { type: string } & Record<string, unknown>;

type Headers = Record<string, string>;

/** Instruction emitted by the core (`Instruction`). */
type Instruction =
  | Delivered
  | { type: 'connect'; socket: number; url: string; protocols: string[] }
  | { type: 'send'; socket: number; data: string }
  | { type: 'disconnect'; socket: number }
  | { type: 'fetch'; request: number; url: string; method?: 'POST'; headers: Headers; body?: string }
  | { type: 'read'; request: number }
  | { type: 'abort'; request: number }
  | { type: 'schedule'; timer: number; delay: number }
  | { type: 'cancel'; timer: number };

/** Instructions forwarded to the upper layer: token requests reply with `token`, validation requests reply with `validated`. */
export type Delivered =
  | { type: 'reply'; id: number; value?: unknown; error?: SerializedError }
  | { type: 'token'; request: number; channel: string }
  | { type: 'validate'; write: number; rows: { table: string; row: Record<string, unknown> }[] }
  | { type: 'changed'; tables: string[] }
  | { type: 'held'; writes: { reason: string; changes: unknown[] }[] }
  | { type: 'status'; channel: string; status: SerializedStatus }
  | { type: 'report'; error: SerializedError }
  | { type: 'warn'; message: string };

export type Fetch = (url: string, init: { method?: 'POST'; headers: Headers; body?: string; signal: AbortSignal }) => Promise<Response>;

/** Network and timer implementations, defaulting to global APIs (replaced with mocks in tests). */
export type Network = {
  socket?: (url: string, protocols: string[]) => WebSocket;
  fetch?: Fetch;
  schedule?: Schedule;
};

const messageOf = (thrown: unknown) => (thrown instanceof Error ? thrown.message : String(thrown));

/** Timeout duration in milliseconds without received data before an HTTP pull fails. */
export const receiveTimeout = 30_000;

/** Schedules a timer callback and returns a cancellation function. */
export type Schedule = (run: () => void, delay: number) => () => void;

/** Caps setTimeout delay to the signed 32-bit integer maximum to avoid immediate expiration on large values. */
const maxTimeout = 2 ** 31 - 1;

/** Schedules a timer callback using setTimeout. */
export function timeout(run: () => void, delay: number) {
  const timer = setTimeout(run, Math.min(delay, maxTimeout));
  return () => clearTimeout(timer);
}

/**
 * Monitors HTTP receive activity and aborts on stall.
 *
 * `heard()` resets the inactivity timer; on timeout, aborts the request controller and rejects `stalled`.
 * `abort(error)` aborts immediately. `done()` deactivates the watch upon completion.
 */
function stallWatch(schedule: Schedule, controller: AbortController) {
  let cancel: (() => void) | undefined;
  let settled = false;
  let stall: (error: Error) => void = () => undefined;
  const stalled = new Promise<never>((_, reject) => {
    stall = reject;
  });
  const abort = (error: Error) => {
    controller.abort();
    stall(error);
  };
  return {
    stalled,
    abort,
    heard: () => {
      if (settled) return;
      cancel?.();
      cancel = schedule(() => abort(new Error(`Pull timed out (no data received for ${receiveTimeout / 1000}s)`)), receiveTimeout);
    },
    done: () => {
      settled = true;
      cancel?.();
    },
  };
}

/** A request in flight, or a successful response kept open: its answers, once read, and what resets its stall watch. */
type Open = { controller: AbortController; heard: () => void; answers?: AsyncGenerator<string> };

/** The core's input for the next answer of a response: the answer, or the end of the response. */
async function answerOf(request: number, answers: AsyncGenerator<string>): Promise<Input> {
  const next = await answers.next();
  return next.done ? { type: 'ended', request } : { type: 'response', request, status: 200, body: next.value };
}

/**
 * Reads response body to completion, invoking heard on each received chunk; handles null body for status 204. Throws once the body passes
 * `frameBytes`, the most an answer holds, as native hosts do: what a server or a proxy answers must not fill the page's memory.
 */
async function readText(response: Response, heard: () => void): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return await response.text();
  return await boundedText(reader, new TextDecoder(), `response body exceeds ${frameBytes} bytes`, heard);
}

export class Shell {
  readonly #core: { control(input: string, now: number): string };
  readonly #socket: NonNullable<Network['socket']>;
  readonly #fetch: Fetch;
  readonly #schedule: Schedule;
  readonly #deliver: (instructions: Delivered[]) => void;
  readonly #sockets = new Map<number, WebSocket>();
  readonly #requests = new Map<number, Open>();
  readonly #timers = new Map<number, () => void>();
  /** Events queued while processing an instruction batch. */
  readonly #inbox: Input[] = [];
  #busy = false;
  #closed = false;

  constructor(core: { control(input: string, now: number): string }, network: Network, deliver: (instructions: Delivered[]) => void) {
    this.#core = core;
    this.#socket = network.socket ?? ((url, protocols) => new WebSocket(url, protocols));
    // Wraps fetch to preserve global context and avoid "Illegal invocation" in browsers.
    this.#fetch = network.fetch ?? ((url, init) => fetch(url, init));
    this.#schedule = network.schedule ?? timeout;
    this.#deliver = deliver;
  }

  /** Dispatches initial instructions buffered when opening the core device. */
  begin(instructions: string) {
    this.#drain(instructions);
  }

  /** Dispatches an input event to the core and executes resulting instructions, queueing nested events until the batch completes. */
  send(input: Input) {
    if (this.#closed) {
      // Late inputs (token answers, timers, socket events) must not drive a core that a newer shell may now be driving.
      if (typeof input.id === 'number') this.#deliver([{ type: 'reply', id: input.id, error: { message: 'Local database is closed' } }]);
      return;
    }
    this.#inbox.push(input);
    this.#drain();
  }

  #drain(first?: string) {
    if (this.#busy) return;
    this.#busy = true;
    try {
      if (first !== undefined) this.#executeAll(first);
      for (let next = this.#inbox.shift(); next; next = this.#inbox.shift()) {
        this.#executeAll(this.#core.control(JSON.stringify(next), Date.now()));
      }
    } finally {
      this.#busy = false;
    }
  }

  #executeAll(instructions: string) {
    const delivered: Delivered[] = [];
    for (const instruction of JSON.parse(instructions) as Instruction[]) this.#execute(instruction, delivered);
    if (delivered.length > 0) this.#deliver(delivered);
  }

  /**
   * Closes the database shell: cancels timers, closes sockets, and aborts requests. Subsequent calls reply "Local database is closed" here: the core takes no input after closing.
   */
  close() {
    this.#closed = true;
    for (const cancel of this.#timers.values()) cancel();
    for (const socket of this.#sockets.values()) socket.close();
    for (const { controller } of this.#requests.values()) controller.abort();
    this.#timers.clear();
    this.#sockets.clear();
    this.#requests.clear();
  }

  #execute(instruction: Instruction, delivered: Delivered[]) {
    switch (instruction.type) {
      case 'connect':
        return this.#connect(instruction.socket, instruction.url, instruction.protocols);
      case 'send':
        return this.#sendOn(instruction.socket, instruction.data);
      case 'disconnect':
        this.#sockets.get(instruction.socket)?.close();
        this.#sockets.delete(instruction.socket);
        return;
      case 'fetch':
        return void this.#request(instruction);
      case 'read':
        return void this.#read(instruction.request);
      case 'abort':
        this.#requests.get(instruction.request)?.controller.abort();
        this.#requests.delete(instruction.request);
        return;
      case 'schedule':
        return this.#timers.set(
          instruction.timer,
          this.#schedule(() => {
            this.#timers.delete(instruction.timer);
            this.send({ type: 'fired', timer: instruction.timer });
          }, instruction.delay),
        );
      case 'cancel':
        this.#timers.get(instruction.timer)?.();
        this.#timers.delete(instruction.timer);
        return;
      default:
        return void delivered.push(instruction);
    }
  }

  /** Opens a WebSocket connection and wires lifecycle events back to the core. */
  #connect(id: number, url: string, protocols: string[]) {
    let socket: WebSocket;
    try {
      socket = this.#socket(url, protocols);
    } catch (error) {
      return this.send({ type: 'failed', id, error: messageOf(error) });
    }
    this.#sockets.set(id, socket);
    const live = () => this.#sockets.get(id) === socket;
    socket.onopen = () => live() && this.send({ type: 'opened', socket: id });
    socket.onmessage = ({ data }) => live() && this.send({ type: 'message', socket: id, data: String(data) });
    socket.onclose = ({ code, reason }) => {
      if (!live()) return;
      this.#sockets.delete(id);
      this.send({ type: 'closed', socket: id, code, reason });
    };
  }

  /** Sends data over a WebSocket connection, ignoring write errors on broken sockets since heartbeats detect disconnection. */
  #sendOn(id: number, data: string) {
    try {
      // The core sends only on sockets it has neither disconnected nor heard closed. Unlike native hosts, which fail loudly, throwing
      // here would drop the rest of the batch without breaking the worker, leaving callers waiting.
      this.#sockets.get(id)?.send(data);
    } catch {
      // Connection broken: heartbeat timeout will detect disconnection.
    }
  }

  /**
   * Executes an HTTP request: a response of frames hands over its first answer, kept open for `read` until it ends, fails, or is
   * aborted; any other response hands over its status and body, a successful one kept open the same way with no further answer.
   */
  #request({ request, url, method, headers, body }: Extract<Instruction, { type: 'fetch' }>) {
    const open: Open = { controller: new AbortController(), heard: () => undefined };
    this.#requests.set(request, open);
    const init = { headers, signal: open.controller.signal, ...(method && { method }), ...(body !== undefined && { body }) };
    return this.#watched(request, open, async () => {
      const response = await this.#fetch(url, init);
      open.heard();
      // Anything but frames (a failed status, or a sign-in form some proxy answers with) is handed over as is, for the core to refuse;
      // a successful one is the response's only answer
      if (response.status !== 200 || response.body === null || response.headers.get('Content-Type') !== framesType) {
        const body = await readText(response, () => open.heard());
        if (response.status === 200)
          open.answers = (async function* () {
            // Its only answer is the body already handed over
          })();
        return { type: 'response', request, status: response.status, body };
      }
      open.answers = unframe(response.body, () => open.heard());
      return await answerOf(request, open.answers);
    });
  }

  /** Reads the next answer of a response kept open. */
  #read(request: number) {
    const open = this.#requests.get(request);
    const answers = open?.answers;
    if (open && answers) return this.#watched(request, open, () => answerOf(request, answers));
  }

  /**
   * Runs one step of a request, aborting it when no data arrives for `receiveTimeout`, and hands its result to the core unless the
   * request was aborted meanwhile; only an answer leaves the response open.
   */
  async #watched(request: number, open: Open, step: () => Promise<Input>) {
    const watch = stallWatch(this.#schedule, open.controller);
    open.heard = watch.heard;
    watch.heard();
    const result = await Promise.race([step(), watch.stalled]).catch((error: unknown) => new Error(messageOf(error)));
    watch.done();
    if (this.#requests.get(request) !== open) return;
    const answered = !(result instanceof Error) && result.type === 'response' && open.answers !== undefined;
    if (!answered) this.#requests.delete(request);
    this.send(result instanceof Error ? { type: 'failed', id: request, error: result.message } : result);
  }
}
