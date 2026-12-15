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
export type Input = {
    type: string;
} & Record<string, unknown>;
type Headers = Record<string, string>;
/** Instructions forwarded to the upper layer: token requests reply with `token`, validation requests reply with `validated`. */
export type Delivered = {
    type: 'reply';
    id: number;
    value?: unknown;
    error?: SerializedError;
} | {
    type: 'token';
    request: number;
    channel: string;
} | {
    type: 'validate';
    write: number;
    rows: {
        table: string;
        row: Record<string, unknown>;
    }[];
} | {
    type: 'changed';
    tables: string[];
} | {
    type: 'held';
    writes: {
        reason: string;
        changes: unknown[];
    }[];
} | {
    type: 'status';
    channel: string;
    status: SerializedStatus;
} | {
    type: 'report';
    error: SerializedError;
} | {
    type: 'warn';
    message: string;
};
export type Fetch = (url: string, init: {
    method?: 'POST';
    headers: Headers;
    body?: string;
    signal: AbortSignal;
}) => Promise<Response>;
/** Network and timer implementations, defaulting to global APIs (replaced with mocks in tests). */
export type Network = {
    socket?: (url: string, protocols: string[]) => WebSocket;
    fetch?: Fetch;
    schedule?: Schedule;
};
/** Timeout duration in milliseconds without received data before an HTTP pull fails. */
export declare const receiveTimeout = 30000;
/** Schedules a timer callback and returns a cancellation function. */
export type Schedule = (run: () => void, delay: number) => () => void;
/** Schedules a timer callback using setTimeout. */
export declare function timeout(run: () => void, delay: number): () => void;
export declare class Shell {
    #private;
    constructor(core: {
        control(input: string, now: number): string;
    }, network: Network, deliver: (instructions: Delivered[]) => void);
    /** Dispatches initial instructions buffered when opening the core device. */
    begin(instructions: string): void;
    /** Dispatches an input event to the core and executes resulting instructions, queueing nested events until the batch completes. */
    send(input: Input): void;
    /**
     * Closes the database shell: cancels timers, closes sockets, and aborts requests. Subsequent calls reply "Local database is closed" here: the core takes no input after closing.
     */
    close(): void;
}
export {};
//# sourceMappingURL=shell.d.ts.map