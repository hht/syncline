/**
 * Handles sync requests in entry Workers: validates protocol version and identity, forwarding valid requests to the destination space.
 */
/** Authenticated identity verified by an entry Worker: target space name and expiry epoch milliseconds. */
export type Identity = {
    space: string;
    expiresAt: number;
};
export declare const expiresHeader = "Syncline-Expires";
export declare const spaceHeader = "Syncline-Space";
/** Parses a numeric header (e.g. expiry epoch ms) forwarded by the entry Worker, returning undefined if missing or non-finite. */
export declare function numberHeader(request: Request, name: string): number | undefined;
/**
 * Shared admission pipeline for sync entry points, open to pages on any origin ({@link crossOrigin}):
 * validates protocol version (rejecting mismatches), authenticates tokens via verify (returning 401 on failure or when `expiresAt` has
 * passed; throwing if `expiresAt` is not a positive finite number, an integrator error), and parses pull URL query parameters (returning 400 on malformed
 * queries without waking the Durable Object), then hands the request's identity to `admitted`.
 */
export declare function admit<T extends {
    expiresAt: number;
}>(request: Request, verify: (token: string) => Promise<T | undefined>, admitted: (identity: T) => Promise<Response>): Promise<Response>;
/** Forwards authenticated sync requests from the entry Worker to the corresponding private space Durable Object. */
export declare function forward<Space extends Rpc.DurableObjectBranded>(request: Request, namespace: DurableObjectNamespace<Space>, verify: (token: string) => Promise<Identity | undefined>): Promise<Response>;
//# sourceMappingURL=forward.d.ts.map