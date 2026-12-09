import type { Op } from './messages.ts';
/** Returns the UTF-8 byte length of a string. */
export declare const utf8Bytes: (text: string) => number;
/** Checks whether a string fits within a UTF-8 byte limit, checking character length first as an early exit. */
export declare const fitsBytes: (text: string, limit: number) => boolean;
/** Returns the character count of an operation serialized as JSON. */
export declare const opChars: (op: Op) => number;
//# sourceMappingURL=size.d.ts.map