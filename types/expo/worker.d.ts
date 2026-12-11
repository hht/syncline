import type { Received } from './client.ts';
import { serializeError } from './errors.ts';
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
export type HostMessage = {
    instance: number;
    call: {
        type: string;
        id?: number;
    } & Record<string, unknown>;
};
/** Message to page: batched replies/notifications for an instance, unhandled errors serialized from the Worker, or a core panic. */
export type WorkerMessage = {
    instance: number;
    received: Received[];
} | {
    type: 'error' | 'broken';
    error: ReturnType<typeof serializeError>;
};
//# sourceMappingURL=worker.d.ts.map