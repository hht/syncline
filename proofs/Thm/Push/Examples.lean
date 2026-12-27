import Thm.Push.Rules

/-! # Examples of pushes to a connection, and an instance of each rule with a premise -/

namespace Push.Examples

/-- Versions 3 and 4 of incarnation 1 changed something the connection subscribes to. -/
def relevant (i v : Nat) : Bool := i == 1 && (v == 3 || v == 4)

-- Caught up at 2, the connection is sent the rows of 3; of 5, which holds nothing for it, nothing; the next rows chain onto 4
#guard play relevant none [.catchUp 2 1 2 true, .round ⟨1, 2, 3, true⟩] = [.rows 1 2 2 [], .rows 1 2 3 [3]]
#guard play relevant (some ⟨1, 4, 4⟩) [.round ⟨1, 4, 5, true⟩, .round ⟨1, 5, 6, true⟩] = []
-- A late 2 after a failed catch-up, then the round after 3: a hint, as it never heard of 3
#guard play relevant none [.catchUp 2 1 2 false, .round ⟨1, 3, 4, true⟩] = [.hint 1 2, .hint 1 4]
-- A round of a space rebuilt since
#guard play relevant (some ⟨1, 4, 4⟩) [.round ⟨2, 0, 1, true⟩] = [.hint 2 1]

example : Whole relevant (.rows 1 2 3 [3]) :=
  complete relevant [.catchUp 2 1 2 true, .round ⟨1, 2, 3, true⟩] _ (by decide)

/-- A device pulled to 2 and landed the rows of 3 holds 3. -/
example : (Device.land ⟨1, 2, fun _ => False⟩ (.rows 1 2 3 [3])).holds 3 :=
  nothing_lost (relevant := relevant)
    (.landed [.catchUp 2 1 2 true, .round ⟨1, 2, 3, true⟩] _
      (.pulled 1 2 _ (fun v le rel => by simp [relevant] at rel; omega)) (by decide))
    3 (by decide) (by decide)

example : (push relevant (some ⟨1, 2, 2⟩) ⟨1, 2, 3, true⟩).1 ≠ some (.hint 1 3) := no_hint _ _ (by decide) (by decide) 1 3

/-- A device whose pull brought it to 5, past the 4 last pushed, lands the rows of 7 there; one at 3 leaves them, and pulls. -/
def later (i v : Nat) : Bool := relevant i v || v == 7
def next : Message := .rows 1 4 7 [7]
#guard play later (some ⟨1, 4, 6⟩) [.round ⟨1, 6, 7, true⟩] = [next]
#guard (Device.land ⟨1, 5, fun _ => False⟩ next).cookie = 7
#guard (Device.land ⟨1, 3, fun _ => False⟩ next).cookie = 3
#guard (Device.land ⟨2, 5, fun _ => False⟩ next).cookie = 5

example : (Device.land ⟨1, 5, fun _ => False⟩ next).cookie = 7 :=
  lands (relevant := later) (p := ⟨1, 4, 6⟩) (r := ⟨1, 6, 7, true⟩) (by decide) rfl (by decide) rfl (by decide) (by decide)

example := told (relevant := relevant) (p := some ⟨1, 2, 2⟩) (r := ⟨1, 3, 4, true⟩) (by decide)
example := caught_up (p := none) (cookie := 2) (i := 1) (v := 3) (answered := true) (by decide)

end Push.Examples
