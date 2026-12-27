/**
 * Wire protocol version negotiation between device and cloud.
 * Device passes its protocol version in query parameters; mismatches determine whether to halt for app upgrades or retry with backoff.
 */
/**
 * Wire protocol version incremented only on breaking wire changes.
 * A change is breaking when a cloud of the current version refuses or misreads it. Such a cloud answers an unknown pull parameter or pull
 * body field with 400 (parsePullRequest, parsePullBody), failing every request carrying it until the cloud is upgraded, and ignores
 * unknown push fields, dropping whatever a new one means.
 * Device passes `v=version` in pull and connection URLs, isolating edge cache keys across protocol revisions.
 * Version mismatches return HTTP 409 or close WebSockets with code 4002.
 * Newer cloud prompts app upgrades; older cloud triggers retry with backoff.
 * @see https://doc.replicache.dev/api/classes/Replicache#onupdateneeded
 * @see https://github.com/rocicorp/mono/blob/main/packages/zero-protocol/src/protocol-version.ts
 */
export declare const protocolVersion = 6;
export declare const versionParam = "v";
export declare const versionMismatch = 4002;
export declare const versionConflict = 409;
//# sourceMappingURL=version.d.ts.map