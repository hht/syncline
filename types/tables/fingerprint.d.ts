/**
 * Computes an FNV-1a hash fingerprint.
 * 32-bit hashes are used for rule index names and row content hashes; 64-bit hex fingerprints are used for schema declarations.
 * @see http://www.isthe.com/chongo/tech/comp/fnv/
 */
export declare function fingerprintOf(text: string): number;
/** Computes a 64-bit FNV-1a hash, formatted as a 16-character hexadecimal string. */
export declare function longFingerprintOf(text: string): string;
//# sourceMappingURL=fingerprint.d.ts.map