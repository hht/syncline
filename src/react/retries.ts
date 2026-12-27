/**
 * When a failing query runs again, and when it has used up its retries, whatever changes run it in between: pure, on times given. What
 * this module must not know: TanStack Query's cache, or how a query runs.
 */

/**
 * A failing query on two clocks: the retries it used and when the next is due as if no change had come, which decide when its error
 * shows, and the same as TanStack Query alone counts them (`own`), which every change starts over; and when it runs again, `next`.
 */
export type Failing = { used: number; due: number; own: number; ownDue: number; next: number };

/**
 * How a query stands once a run from `started` failed at `now`, `count` retries into its fetch (0 for the run a change started), `last`
 * being how it stood before, or undefined for a first failure; `delayOf` gives the delay before each retry and is asked once for each.
 *
 * Laws, proven for the Lean definitions `Retries.failed` and `Retries.fresh`: without changes both clocks are TanStack Query's; changes
 * never hasten the time the retries are used up, the time their runs take included; when runs take no time, changes do not delay it
 * either, and the query runs at each time TanStack Query alone would run it.
 */
export function failed(
  last: Failing | undefined,
  count: number,
  started: number,
  now: number,
  delayOf: (retries: number) => number,
): Failing {
  const delays = new Map<number, number>();
  const dueAfter = (retries: number) => {
    // Neither NaN nor a negative delay, which a timer takes as 0
    const delay = delays.get(retries) ?? Math.max(0, delayOf(retries) || 0);
    delays.set(retries, delay);
    return now + delay;
  };
  if (!last) return { used: count, due: dueAfter(count), own: count, ownDue: dueAfter(count), next: dueAfter(count) };
  // A timer may start a retry a little early
  const reached = (due: number, at: number) => due <= at || (count > 0 && due <= last.next);
  // A run of a change under way when the retry was due started too early to be it
  const retried = reached(last.due, started);
  const used = retried ? last.used + 1 : last.used;
  const due = retried ? dueAfter(used) : last.due;
  const ticked = reached(last.ownDue, now);
  const own = count === 0 ? 0 : last.own + Number(ticked);
  const ownDue = count === 0 || ticked ? dueAfter(own) : last.ownDue;
  // Made up for after the first delay, not at once: writes coming about as fast as the query runs would cut each other's runs for ever
  const missed = !retried && due <= now;
  return { used, due, own, ownDue, next: Math.min(ownDue, missed ? dueAfter(0) : due) };
}
