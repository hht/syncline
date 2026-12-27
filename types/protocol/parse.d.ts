import { type Change, type Cookie, type KeyRange, type Mutation, type Progress, type Value } from './messages.ts';
/**
 * Boundary parsing of what the cloud receives from devices: pushed mutations, plus the value checks pull requests share
 * (the device core parses what the cloud sends).
 * Throws on malformed inputs without guessing.
 */
type Json = Record<string, unknown>;
export declare const isObject: (value: unknown) => value is Json;
/** A plain record, such as an object literal or a module namespace object, and not an array, a Date, a Map, or a class instance. */
export declare const isRecord: (value: unknown) => value is Record<string, unknown>;
export declare const isCount: (value: unknown) => value is number;
export declare function invalid(what: string, value: unknown): never;
export declare function cookie(value: unknown): Cookie;
export declare const isValues: (value: unknown) => value is Record<string, Value>;
export declare const isProgress: (value: unknown) => value is Progress;
export declare const isNames: (value: unknown) => value is string[];
export declare function bounds({ after, until }: Json): Omit<KeyRange, 'key'>;
/** Parses mutation changes, requiring a non-empty array of recognized row modifications. */
export declare function parseChanges(value: unknown): Change[];
/**
 * Pushed client write received by the cloud.
 * Mutations with unrecognized changes carry original changes and a malformed reason
 * so the cloud can hold the write and advance the sequence number without rejecting the batch.
 */
export type Pushed = Mutation | (Omit<Mutation, 'changes'> & {
    changes: unknown;
    malformed: string;
});
/**
 * Parses a push batch of client mutations ordered by client sequence.
 * Rejects the batch if array structure or mutation identities are invalid;
 * mutations with malformed changes are preserved as held writes.
 */
export declare function parseMutations(text: string): Pushed[];
export declare function parseCookie(text: string | null): Cookie | null;
export {};
//# sourceMappingURL=parse.d.ts.map