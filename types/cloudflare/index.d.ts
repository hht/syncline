import { type ExportOptions } from '../features/exports.ts';
import type { Schema } from '../tables/table-definitions.ts';
import { SpaceObject, type SpaceOptions } from './durable-object.ts';
export type { Bucket } from '../cloud/buckets.ts';
export type { SynclineEvent } from '../cloud/events.ts';
export type { BucketRules } from '../cloud/rules.ts';
export type { Transaction } from '../cloud/transaction.ts';
export { d1Exporter } from '../features/d1.ts';
export type { Exporter } from '../features/exports.ts';
export type { Change } from '../protocol/messages.ts';
export { ValidationError } from '../tables/validation.ts';
export { eraseSpace, restoreSpace } from './durable-object.ts';
export { forward, type Identity } from './forward.ts';
export { forwardShared, type SharedDefinition, type SharedIdentity, SynclineBroadcast, SynclineSharedEntry, SynclineSharedSpace, } from './shared.ts';
/** Base Durable Object for private spaces, extending {@link SpaceObject} with online checksum verification and exports. */
export declare class SynclineSpace<Env = unknown> extends SpaceObject<Env> {
    constructor(ctx: DurableObjectState, env: Env, schema: Schema, options?: SpaceOptions & ExportOptions);
}
//# sourceMappingURL=index.d.ts.map