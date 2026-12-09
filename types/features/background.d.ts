import type { OpenOptions } from '../expo/syncline.ts';
/**
 * Defines background sync work. The `options` callback provides the database configuration (same as `openSyncline`); returns undefined
 * when signed out to skip the run. Must be called at the top level of a module.
 */
export declare function defineBackgroundSync(options: () => OpenOptions | undefined | Promise<OpenOptions | undefined>): void;
/** Starts background sync after sign-in. The system wakes the app no more often than every `minimumInterval` minutes (minimum 15). */
export declare const startBackgroundSync: ({ minimumInterval }?: {
    minimumInterval?: number;
}) => Promise<void>;
/** Stops background sync on sign-out. */
export declare const stopBackgroundSync: () => Promise<void>;
//# sourceMappingURL=background.d.ts.map