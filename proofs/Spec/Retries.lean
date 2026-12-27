/-!
# When a failing query runs again, and when it shows its error

A query that fails runs again after a delay, `d n` after `n` retries, and shows its error once its retries are used up. TanStack Query
counts both from the start of a fetch, and each change of a table the query reads starts another, so a query failing while changes keep
coming never showed its error. Two clocks run apart instead:

- `used` and `due`: the retries used and when the next is due, as if no change had come. They alone decide when the error shows.
- `own` and `ownDue`: the same as TanStack Query alone counts them, which every change starts over. They keep a query from recovering
  later than it would have with TanStack Query alone.

The query runs again when the first of the two is due (`next`). A run of a change still under way when the retry of `due` was due started too
early to be that retry: the next run makes up for it, after the first delay at the latest. Times are milliseconds.
-/

namespace Retries

structure Failing where
  used : Nat
  due : Nat
  own : Nat
  ownDue : Nat
  /-- When the query runs again. -/
  next : Nat
  deriving DecidableEq, Repr

/-- A query whose run failed at `now` with nothing carried over, `count` retries into its fetch. -/
def fresh (d : Nat → Nat) (count now : Nat) : Failing :=
  { used := count, due := now + d count, own := count, ownDue := now + d count, next := now + d count }

/-- A clock that stands at `n` retries, the next due at `due`, once a run failed at `now`: `reached` if the run was that retry. -/
def tick (d : Nat → Nat) (n due now : Nat) (reached : Bool) : Nat × Nat :=
  if reached then (n + 1, now + d (n + 1)) else (n, due)

/-- How a failing query stands once another run, from `started`, failed at `now`, `count` retries into its fetch: 0 for the run a change started. -/
def failed (d : Nat → Nat) (r : Failing) (count started now : Nat) : Failing :=
  -- A retry starts at `next`, or a little early
  let reached := fun due at_ => decide (due ≤ at_) || (decide (0 < count) && decide (due ≤ r.next))
  let retried := reached r.due started
  let (used, due) := tick d r.used r.due now retried
  let (own, ownDue) := if count = 0 then (0, now + d 0) else tick d r.own r.ownDue now (reached r.ownDue now)
  { used, due, own, ownDue, next := min ownDue (if !retried && decide (due ≤ now) then now + d 0 else due) }

/-- What a query shows, or that it waits to run again. -/
inductive State where
  | rows
  | error
  | failing (r : Failing)
  deriving DecidableEq, Repr

/-- What runs a query: its next retry, a change of its tables, or anything else, such as the app or the user trying again. -/
inductive Event where
  | retry
  | change
  | again
  deriving DecidableEq, Repr

/-- The state after a run failed with `limit` retries allowed. -/
def shown (limit : Nat) (r : Failing) : State := if limit ≤ r.used then .error else .failing r

/-- A run that starts and ends at `now`, for `event`; `fails` tells how it ended. -/
def step (d : Nat → Nat) (limit : Nat) (s : State) (event : Event) (now : Nat) (fails : Bool) : State :=
  if fails then
    match s, event with
    | .failing r, .retry => shown limit (failed d r 1 now now)
    | .failing r, .change => shown limit (failed d r 0 now now)
    | _, _ => shown limit (fresh d 0 now)
  else .rows

/-- A query's runs until `stop`: at each time in `changes`, at each in `agains`, and at its retries, failing while `broken` says so.
Of what comes at one time, retries run first, then the changes. Every run with the state after it, latest first. -/
def play (d : Nat → Nat) (limit : Nat) (broken : Nat → Bool) (stop : Nat) :
    (fuel : Nat) → (events : List (Nat × Event)) → State → List (Nat × State) → List (Nat × State)
  | 0, _, _, runs => runs
  | fuel + 1, events, s, runs =>
    let retry := match s with
      | .failing r => some r.next
      | _ => none
    let run := fun (event : Event) (now : Nat) (rest : List (Nat × Event)) =>
      if stop ≤ now then runs
      else
        let s := step d limit s event now (broken now)
        play d limit broken stop fuel rest s ((now, s) :: runs)
    match events, retry with
    | (at_, event) :: rest, some next => if next ≤ at_ then run .retry next events else run event at_ rest
    | (at_, event) :: rest, none => run event at_ rest
    | [], some next => run .retry next []
    | [], none => runs

end Retries
