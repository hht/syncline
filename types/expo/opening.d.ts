import type { OpenOptions, Schema } from './syncline.ts';
/**
 * What answers the core's token request: the text token() resolved to, or an error at once for anything else, which the core could
 * not send or decode and would retry or wait out until the token request times out. The error states the rule and the value's type,
 * never the value: it reaches downloadError, and the value may be a credential. Reading the type never throws, unlike converting
 * the value or reading its Symbol.toStringTag, which a getter may throw from.
 */
export declare function tokenAnswer(value: unknown): {
    token: string;
    error?: never;
} | {
    error: string;
    token?: never;
};
/** Returns the tables of openShared's arguments, throwing naming any argument that is not as documented. */
export declare function sharing(name: unknown, options: {
    schema: unknown;
    url: unknown;
    token?: unknown;
    userID?: unknown;
}): import("drizzle-orm/sqlite-core").SQLiteTable<import("drizzle-orm/sqlite-core").TableConfig>[];
/** Serializes opening options for the core: encodes tables as metadata; leaves daily checksum rows to core defaults unless specified. */
export declare function opening<S extends Schema>(options: OpenOptions<S>): {
    checksum: {
        rowsPerDay?: never;
    } | {
        rowsPerDay: number;
    };
    discardPending?: true;
    config: {
        synced: import("../tables/device-definitions.ts").TableDefinition[];
        localOnly: import("../tables/device-definitions.ts").TableDefinition[];
        readOnly: string[];
        retired: string[];
        schemas: string[];
        atomic: {
            table: string;
            columns: string[];
        }[];
    };
    owner: string;
};
//# sourceMappingURL=opening.d.ts.map