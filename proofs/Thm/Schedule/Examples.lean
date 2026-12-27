import Thm.Schedule.Resets

/-! # Examples of tasks being scheduled, and an instance of each rule with a premise -/

namespace Schedule.Examples

def play (events : List Event) : State := events.foldl step ⟨[], []⟩

-- Task 1 runs and ends: its entry goes
#guard (play [.by_ 1 5 true, .begin_ 5, .settle 1 6 .done, .clear 1]).table = []
-- Scheduled again during its run, it stays
#guard (play [.by_ 1 5 true, .begin_ 5, .by_ 1 9 true, .settle 1 6 .done, .clear 1]).table = [⟨1, 9, 0, false, 0⟩]
-- Cut off by a reset, it is due again after the lease
#guard (play [.by_ 1 5 true, .begin_ 5, .reset]).table = [⟨1, 5 + lease, 0, true, 1⟩]
-- Failing, it waits, and being scheduled meanwhile does not shorten that
#guard (play [.by_ 1 5 true, .begin_ 5, .settle 1 6 (.failed 10 25), .clear 1, .by_ 1 7 true]).table = [⟨1, 16, 1, false, 0⟩]
#guard [1, 2, 3, 4].map (delay 10 25) = [10, 20, 25, 25]
-- A task that cut a run off runs alone, and the other one due after it
#guard (play [.by_ 1 5 true, .begin_ 5, .reset, .by_ 1 5 true, .by_ 2 5 true, .begin_ 6]).runs = [⟨1, 0⟩]
-- The third time in a row was the last for a day
#guard (play [.by_ 1 5 true, .begin_ 5, .reset, .by_ 1 5 true, .begin_ 5, .reset, .by_ 1 5 true, .begin_ 5, .reset, .by_ 1 5 true,
  .begin_ 7]).table = [⟨1, 7 + pause, 1, false, 2⟩]
#guard alarm [⟨1, 5, 0, false, 0⟩, ⟨2, 3, 0, false, 0⟩] none = some 3
#guard alarm [⟨1, 5, 0, false, 0⟩] (some 8) = some 9

def one : Table := [⟨1, 5, 0, false, 0⟩]

example := goes (s := ⟨one, []⟩) (n := 1) (e := ⟨1, 5, 0, false, 0⟩) (event := .cancel 1) (by decide) (by decide) (by decide)
example := asked (n := 1) ⟨one, []⟩ 3 true (.inl rfl)
example (e : Entry) := leased_by (s := ⟨one, []⟩) (n := 1) (event := .begin_ 5) (e := e) (by decide) (fun x h => by cases h; rfl)
example := begins (t := one) (n := 1) (e := ⟨1, 5, 0, false, 0⟩) (now := 5) (by decide) (by decide) (by decide)
example := fewer (t := one) (now := 5) (by decide)
example := wakes (t := one) (ran := some 8) (e := ⟨1, 5, 0, false, 0⟩) (by decide)
example := not_early (t := one) (ran := none) (a := 5) (by decide)
example := fails (t := one) ⟨1, 2⟩ 5 10 25
example := doubles 10 25 1

/-- The unfinished starts of task 1 after events. -/
def startsOf (events : List Event) : List Nat := (events.foldl (fun (s, starts) e => (step s e, e.starts 1 s starts)) ((⟨[], []⟩ : State), [])).2

/-- Task 1 scheduled at once whenever the object is back, and resetting it. -/
def again (now : Nat) : List Event := [.by_ 1 now true, .begin_ now, .reset]

#guard startsOf ([5, 6, 7, 8, 9, 8 + pause, 9 + pause].flatMap again) = [8 + pause, 7, 6, 5]

example : ∃ starts, Reached 1 (step (step (step ⟨[], []⟩ (.by_ 1 5 true)) (.begin_ 5)) .reset) 5 starts :=
  ⟨_, .step .reset (.step (.begin_ 5) (.step (.by_ 1 5 true) .start (by simp)) (by simp [Event.clock])) (by simp)⟩
example {s : State} {clock a b : Nat} (h : Reached 1 s clock [b, 7, 6, a]) : a + pause ≤ b := three_a_day h (i := 0) rfl rfl

end Schedule.Examples
