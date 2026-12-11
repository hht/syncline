import type { Cookie, Progress } from '../protocol/messages.ts';
import type { Commits } from './commits.ts';
/** Computes progress after reading a chunk: `from` is incremental start (null for full pulls), `at` is the tail commit, `sent` is op characters in this chunk; `before` is carried from the previous cursor (undefined on first chunk, where total is initialized). */
export declare function progressAfter(commits: Commits, { from, at, sent, databaseSize }: {
    from: Cookie | null;
    at: Cookie;
    sent: number;
    databaseSize: number;
}, before: Progress | undefined): Progress;
//# sourceMappingURL=progress.d.ts.map