import Thm.Retries.Rules

/-!
# Examples of a failing query, and an instance of each rule with a premise

Delays are TanStack Query's own, 1, 2, and 4 seconds, 3 retries allowed: alone, a query first failing at 0 runs again at 1, 3, and 7
seconds.
-/

namespace Retries.Examples

def delay (n : Nat) : Nat := min (1000 * 2 ^ n) 30000

/-- When a query first run at 0 runs, and what it then shows. -/
def runs (broken : Nat → Bool) (events : List (Nat × Event)) (stop : Nat := 20000) : List (Nat × String) :=
  (play delay 3 broken stop 200 ((0, .again) :: events) .rows []).reverse.map fun (at_, s) =>
    (at_, match s with | .rows => "rows" | .error => "error" | .failing _ => "failing")

-- Without changes
#guard runs (fun _ => true) [] = [(0, "failing"), (1000, "failing"), (3000, "failing"), (7000, "error")]
-- A change adds runs, and the error shows at 7 seconds still
#guard runs (fun _ => true) [(800, .change)]
  = [(0, "failing"), (800, "failing"), (1000, "failing"), (1800, "failing"), (3000, "failing"), (3800, "failing"), (7000, "error")]
-- Healthy from 1.2 seconds, it recovers at 1.8, a second after the change, as with TanStack Query alone
#guard runs (· < 1200) [(800, .change)] = [(0, "failing"), (800, "failing"), (1000, "failing"), (1800, "rows")]
-- Run again by anything else, it has every retry again
#guard runs (fun _ => true) [(6900, .again)] 14000
  = [(0, "failing"), (1000, "failing"), (3000, "failing"), (6900, "failing"), (7900, "failing"), (9900, "failing"), (13900, "error")]

theorem delay_pos (n : Nat) : 0 < delay n := by
  have : 0 < 2 ^ n := Nat.two_pow_pos n
  simp [delay]
  omega

/-- A change at 800 and the retry at 1000 after a first failure at 0. -/
theorem twice : Failed delay 0 [800] 1000 (failed delay (failed delay (fresh delay 0 0) 0 800 800) 1 1000 1000) :=
  .run (count := 1) (.run (count := 0) .first (by decide) (by decide) (by decide)) (by decide) (by decide) (by decide)

/-- Runs of 400: a change at 800, whose run is under way when the retry is due at 1000, and the retry at 2200 making up for that one. -/
theorem slow : Slow delay 400 0 2600 (failed delay (failed delay (fresh delay 0 0) 0 800 1200) 1 2200 2600) :=
  .run (.run .first (by decide) (by decide) (by decide)) (by decide) (by decide) (by decide)

/-- TanStack Query alone over the same change at 800, which retries at 1800. -/
theorem changed : Alone delay 0 [800] 1800 1 3800 := .retry (.change .first (by decide) (by decide))

example : 0 + spent delay 1 + 1 * 400 ≤ 2600 := error_not_early (limit := 1) slow (by decide)
example := error_not_late (limit := 3) twice (by decide)
example := error_at_last (limit := 1) twice delay_pos
example := alone delay 0 0 1000 1400 (by decide) (by decide)
example : ∃ r, Failed delay 0 [800] 1800 r ∧ r.own = 1 ∧ r.ownDue = 3800 := follows delay_pos changed

end Retries.Examples
