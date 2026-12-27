import Thm.Cached.Rules

/-! # Examples of landing chunks from a cache, and an instance of each rule with a premise -/

namespace Cached.Examples

open Pull (Cut Entry Evolves Space)

/-- A space of three rows in bucket 1, whose every version changed row 0, which holds the version, so far as it goes. -/
def at_ (v : Nat) : Space where
  tables := 1
  size := 3
  rows := fun t k => if t = 0 ∧ k < 3 then some (if k = 0 then v else 10 + k, [1]) else none
  synced := (· == 0)
  covers := fun _ b => b == 1
  since := fun _ => 0
  log := List.replicate v [Entry.row 0 0 [1]]

/-- Chunks of two operations. -/
def twos : Cut := ⟨fun _ => false, 2, fun _ => 1⟩
def whole : Cut := ⟨fun _ => false, 100, fun _ => 1⟩

/-- A chunk as version `v` answers it, from where the device stands, or the start. -/
def ask (m : Mirror) (v : Nat) (cut : Cut) : Copy :=
  copy (at_ v) [1] cut 50 0 (match m.stage with | some g => g.next | none => Pull.fullFrom 2)

def shows (m : Mirror) : Option Nat × List (Option Nat) × Option Nat := (m.version, [0, 1, 2].map (m.rows 0), m.floor none)

def fresh : Mirror := ⟨fun _ _ => none, none, [], none⟩
/-- The first chunk, computed at version 5. -/
def begun : Mirror := fresh.take (ask fresh 5 twos)
/-- The last one, from a copy computed at version 3: too old to land. -/
def early : Mirror := begun.take (ask begun 3 whole)
/-- The next, computed at version 5 or later as asked. -/
def landed : Mirror := early.take (ask early 6 whole)

#guard shows begun = (none, [none, none, none], none)
#guard shows early = (none, [none, none, none], some 5)
#guard shows landed = (some 6, [some 6, some 11, some 12], none)
-- A last chunk as late as the first lands at once
#guard shows (begun.take (ask begun 5 whole)) = (some 5, [some 5, some 11, some 12], none)
-- A chunk for another subscription drops those kept aside
#guard ((begun.take { ask fresh 5 twos with sub := [2] }).stage.map (·.ops.length)) = some 2
-- Rows pushed from version 4, which the device is past, bring it from 6 to 8
#guard shows (landed.take (push (at_ 8) [1] 4)) = (some 8, [some 8, some 11, some 12], none)
-- A device that heard of a version past its own asks for it, and one that did not asks for nothing
#guard landed.floor (some 7) = some 7
#guard landed.floor (some 6) = none

theorem sound (v : Nat) : (at_ v).Sound where
  tables := fun t h => by simp [at_] at h; subst h; simp [at_]
  size := fun t k h => by
    simp only [at_] at h ⊢
    exact ite_eq_right (by omega)
  covers := fun t k b m => by
    simp only [Space.own, at_] at m
    split at m
    · rename_i row
      split at row
      · cases row; simpa [at_] using m
      · cases row
    · cases m
  left := fun i j c t ci cj _ => by
    have : ∀ c ∈ (at_ v).log, ∀ e ∈ c, e ≠ Entry.leave t := by simp [at_]
    exact absurd rfl (this c (List.mem_of_getElem? ci) _ (List.mem_of_getElem? cj))

theorem grows (u v : Nat) (le : u ≤ v) : Evolves (at_ u) (at_ v) where
  tables := rfl
  log := ⟨List.replicate (v - u) [Entry.row 0 0 [1]], by simp [at_]; omega⟩
  stays := fun t synced _ => ⟨synced, rfl, rfl, fun k => by
    have zero : t = 0 := by simpa [at_] using synced
    subst zero
    by_cases same : k ≠ 0 ∨ u = v
    · refine .inl ?_
      rcases same with other | rfl
      · simp [at_, other]
      · rfl
    · have first : k = 0 := by omega
      subst first
      refine .inr fun b own => ⟨u, 0, [Entry.row 0 0 [1]], [1], ?_, ?_, rfl, ?_⟩
      · simp [at_]
      · simp [at_, List.getElem?_replicate]; omega
      · simpa [at_, Space.own] using own⟩
  leaves := fun t synced no => by simp [at_] at synced no; exact absurd synced no

theorem history : History at_ := ⟨sound, grows, fun v => by simp [at_]⟩

theorem reached : Reached at_ landed :=
  have first : Reached at_ begun := .took 5 twos 50 0 .start (by decide) (.full 2 rfl (by decide) nofun)
  have second : Reached at_ early := .took 3 whole 50 0 first (by decide) (.goes_on (g := fresh.with (ask fresh 5 twos)) rfl (by unfold Known; decide))
  .took 6 whole 50 0 second (by decide) (.goes_on (g := begun.with (ask begun 3 whole)) rfl (by unfold Known; decide))

example : landed.rows = (at_ 6).shown [1] := right history reached rfl
/-- Another pull, from the version held. -/
example := never_back history reached (u := 8) (sub := [1]) (by decide) whole 50 0
  (.since 6 8 [] rfl rfl (by decide) (by decide) (by decide) (by simp [show landed.sub = [1] from rfl]) (by simp)) rfl
theorem keyed (v base : Nat) : Keyed (at_ v) base := ⟨fun _ _ => Nat.zero_le _, by simp [at_]⟩

example : (landed.take (push (at_ 8) [1] 4)).rows = (at_ 8).shown [1] :=
  right history (.pushed (v := 6) 4 8 reached rfl rfl (by decide) (by decide) (keyed 8 4)) rfl
example (g : Stage) (kept : early.kept [1] = some g) := lands_late (c := ask early 6 whole) rfl kept
example := floored (m := early) (c := ask early 6 whole) (heard := none) (n := 5) rfl (by decide) rfl

end Cached.Examples
