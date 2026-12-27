/**
 * When a failing query runs again, and when it has used up its retries, whatever changes run it in between: pure, on times given. What
 * this module must not know: TanStack Query's cache, or how a query runs.
 */
/**
 * A failing query on two clocks: the retries it used and when the next is due as if no change had come, which decide when its error
 * shows, and the same as TanStack Query alone counts them (`own`), which every change starts over; and when it runs again, `next`.
 */
export type Failing = {
    used: number;
    due: number;
    own: number;
    ownDue: number;
    next: number;
};
/**
 * How a query stands once a run from `started` failed at `now`, `count` retries into its fetch (0 for the run a change started), `last`
 * being how it stood before, or undefined for a first failure; `delayOf` gives the delay before each retry and is asked once for each.
 *
 * Laws, proven for the Lean definitions `Retries.failed` and `Retries.fresh`: without changes both clocks are TanStack Query's; changes
 * never hasten the time the retries are used up, the time their runs take included; when runs take no time, changes do not delay it
 * either, and the query runs at each time TanStack Query alone would run it.
 */
export declare function failed(last: Failing | undefined, count: number, started: number, now: number, delayOf: (retries: number) => number): Failing;
//# sourceMappingURL=retries.d.ts.map