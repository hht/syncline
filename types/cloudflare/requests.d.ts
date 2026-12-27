export declare const isSocket: (request: Request) => boolean;
/**
 * Strips the token before forwarding to Durable Objects to avoid leaking it into logs or error traces:
 * removes the Authorization header on HTTP pulls, and removes the token subprotocol on WebSockets.
 */
export declare function withoutToken(request: Request): Request<unknown, CfProperties<unknown>>;
/** Extracts the client token from the WebSocket subprotocol or HTTP Authorization header. */
export declare function tokenOf(request: Request): string | undefined;
/** Extracts the schema fingerprint from WebSocket subprotocols or HTTP headers, or undefined if omitted. */
export declare const schemaFingerprintOf: (request: Request) => string | undefined;
/** Reads request body up to limit bytes, returning undefined if limit is exceeded. */
export declare function textWithin(request: Request, limit: number): Promise<string | undefined>;
//# sourceMappingURL=requests.d.ts.map