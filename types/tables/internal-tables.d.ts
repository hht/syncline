import { type Storage } from '../sqlite/storage.ts';
/**
 * Internal schema and migration steps for cloud SQLite storage.
 * Version steps track schema evolutions, storing down statements to support rollbacks when cloud workers revert to earlier deployments.
 * Migrations execute inside a single transaction and use internal tracking tables rather than PRAGMA user_version.
 * @see https://github.com/powersync-ja/powersync-sqlite-core/blob/main/crates/core/src/migrations.rs
 */
type Step = {
    up: string[];
    down: string[];
};
/** Migration steps ordered by 1-based version number; a released step never changes, later releases only append. */
export declare const steps: Step[];
/** Migrates internal metadata tables up or down to match the expected version. */
export declare function prepareInternalTables(storage: Storage): void;
export {};
//# sourceMappingURL=internal-tables.d.ts.map