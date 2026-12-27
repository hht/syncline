import { type Change, type Cookie } from '../protocol/messages.ts';
import { type PullRequest } from '../protocol/pull-url.ts';
import { type Events } from './events.ts';
import type { Space } from './space.ts';
import type { Transaction } from './transaction.ts';
/**
 * Manages private space connections and broadcasts mutations to online devices.
 *
 * Runs inside the space's Durable Object, using hibernatable WebSockets.
 * The connection URL carries the device's cookie; on successful authentication and validation,
 * a catch-up message is sent on this socket followed by sequential commit notifications.
 * Sockets without cookies or with cookies off current history (rolled back via PITR or truncated)
 * are closed so the device can pull over HTTP (refetch from scratch, keeping pending writes) and reconnect.
 * Large catch-up or notification payloads send hints instead.
 * Authentication only inspects expiration: integrator Workers validate tokens before routing here,
 * and sockets are closed with expired once their expiration timestamp passes.
 * What it should not know: token verification logic, application business domain, or response formatting.
 * @see https://developers.cloudflare.com/durable-objects/best-practices/websockets/
 * @see https://github.com/rocicorp/mono/blob/main/packages/zero-client/src/client/zero.ts
 */
/** Socket interface: represents the server end of a Durable Object WebSocket. Attachments persist across hibernation. */
export type Socket = {
    readonly readyState: number;
    send(message: string): void;
    close(code?: number, reason?: string): void;
    serializeAttachment(value: unknown): void;
    deserializeAttachment(): unknown;
};
/** Durable Object context methods for accepting and querying hibernatable WebSockets. */
export type Sockets<S extends Socket> = {
    acceptWebSocket(socket: S): void;
    getWebSockets(): S[];
};
/** Default maximum concurrent WebSocket connections per private space. */
export declare const defaultConnections = 32;
/** Closes a WebSocket connection and emits connection.closed. */
export declare function closeSocket(events: Events, socket: Socket, code: number, reason: string): void;
/** Upload and connection limits of a space, as integrators set them. */
type Limits = {
    quota?: Quota | undefined;
    dailyWrites?: number | undefined;
    connections?: number | undefined;
};
/**
 * Returns the limits with the default connection count, throwing naming any limit that is not as documented; spaces call it before
 * touching storage, so a refused start commits nothing.
 */
export declare function serverLimits({ quota, dailyWrites, connections }: Limits): {
    quota: Quota | undefined;
    dailyWrites: number | undefined;
    connections: number;
};
/**
 * Token-bucket write quota: refills rate rows per second up to burst rows (rows are count of pushed changes).
 * Batches exceeding available tokens are rejected with overQuota to trigger backoff; batches exceeding burst
 * are allowed once burst tokens accumulate, running a temporary deficit that recovers over time.
 * Token state resides in object memory and resets to burst on wake from eviction.
 * @see https://developers.cloudflare.com/waf/rate-limiting-rules/parameters/
 */
export type Quota = {
    rate: number;
    burst: number;
};
export declare class Server<S extends Socket> {
    #private;
    /**
     * Initializes Server.
     * limit specifies HTTP pull chunk budget; WebSocket messages are further capped at socketLimit bytes.
     * events receives connection closures and push failures; quota enforces token bucket rate limiting;
     * dailyWrites caps billed SQLite row writes per UTC day; connections caps concurrent open sockets (default 32).
     * Closes the sockets still attached with pullNeeded when space changed its sync scope on open.
     */
    constructor(sockets: Sockets<S>, space: Space, limit?: number, events?: Events, given?: Limits);
    /**
     * Accepts an incoming WebSocket connection.
     *
     * cookie is the parsed client cookie from the connection URL; expiresAt is the auth expiration timestamp;
     * fingerprint is the client schema fingerprint (mismatches close with schemaMismatch for HTTP resolution).
     * Validation, broadcast enrollment, and catch-up execute synchronously to ensure live notifications chain seamlessly.
     * If already at head, an empty catch-up poke is sent to confirm connection establishment (matching Zero's connected message).
     * Payloads exceeding socketLimit send a hint prompting HTTP pull while keeping the socket open.
     * Sockets are accepted before closing because workerd throws when closing unaccepted sockets.
     * space is the verified space identifier forwarded in pokes and hints to detect account switches.
     * @see https://websockets.spec.whatwg.org/#feedback-from-the-protocol
     */
    accept(socket: S, cookie: Cookie | null, expiresAt: number, fingerprint?: string, space?: string): void;
    /**
     * Processes an incoming push batch and broadcasts notifications for new commits.
     *
     * Expired connections are closed without executing writes; clients reconnect with fresh tokens.
     * Non-executable mutations are held by Space while advancing lmid.
     * Storage errors do not advance lmid for the failing write: the connection closes with 1011 and throws,
     * prompting client backoff and retry. If preceding writes in the batch already committed, other online
     * devices receive hints to pull over HTTP (HandlePush in TLA+ models).
     * Malformed batches, payloads exceeding pushBytes, or unparseable mutation envelopes close with invalidPush.
     * Sockets closed by cloud (e.g. rejected on accept with 4000) ignore incoming messages (HandlePush accepts pushes only from active connections).
     */
    receive(socket: S, message: string): void;
    /** Executes a server write transaction and broadcasts notifications to online devices (skips poke construction if no sockets are open). */
    mutate(write: (tx: Transaction) => void): void;
    /** Resubmits a held write and broadcasts notifications to online devices; throws if execution still fails. */
    resubmit(client: string, id: number, changes?: Change[]): void;
    /**
     * Returns the cloud schema definition when fingerprint mismatches client declaration, or undefined if compatible or omitted.
     * The schema text is used as the body of HTTP schemaConflict responses for client-side compatibility evaluation.
     */
    schemaConflict(fingerprint: string | undefined): string | undefined;
    /**
     * Answers an HTTP pull as a stream: its chunk, then after each intermediate chunk the chunk answering the pull the device would send
     * next ({@link continued}), each read when asked for, so writes between them land as they do between separate pulls. Ends after a
     * final chunk, after `streamAnswers` chunks, or when an answer is asked for from `expiresAt` on (epoch milliseconds, the token's).
     */
    pulls(request: PullRequest, expiresAt: number, space?: string): Generator<string, void, unknown>;
}
export {};
//# sourceMappingURL=server.d.ts.map