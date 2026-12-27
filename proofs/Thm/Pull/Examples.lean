import Thm.Pull.Rules

/-! # Examples of pulls, and an instance of each rule with a premise -/

namespace Pull.Examples

/-- Table 0 in sync since version 1, its rows 0 and 2 in bucket 1 and row 1 in bucket 2, row 0 changed twice since. -/
def space : Space where
  tables := 1
  size := 3
  rows := fun t k => if t = 0 then [some (10, [1]), some (11, [2]), some (12, [1])].getD k none else none
  synced := (· == 0)
  covers := fun _ b => b == 1 || b == 2
  since := fun _ => 1
  log := [[], [.row 0 0 [1]], [.row 0 0 [1], .row 0 1 [2]]]

def anywhere : Cut := ⟨fun _ => false, 100, fun _ => 1⟩
/-- Chunks of one operation. -/
def ones : Cut := ⟨fun _ => false, 1, fun _ => 1⟩

def ops (p : Position) (cut : Cut) : List Op × Bool := let (c, done) := chunk space [1] cut 50 0 p; (c.ops, done)

-- In full to version 1, then the log: row 0, sent by the scan, is not sent again, and row 1 is in no bucket subscribed to
#guard ops (fullFrom 1) anywhere = ([.put 0 0 10, .put 0 2 12], true)
-- Full after its first row, the chunk ends in the scan
#guard ops (fullFrom 1) ones = ([.put 0 0 10], false)
-- From version 1 the row changed twice is sent once, and the full chunk still goes past what sends nothing
#guard ops (sinceFrom 1 3 (fun _ => none) []) ones = ([.put 0 0 10], true)
-- A range to have again is dropped first
#guard ops (sinceFrom 3 3 (fun t => if t = 0 then some ⟨some 0, none⟩ else none) []) anywhere = ([.drop 0 ⟨some 0, none⟩, .put 0 2 12], true)

theorem sound : space.Sound where
  tables := fun t h => by simp [space] at h; subst h; decide
  size := fun t k h => by
    simp only [space] at h ⊢
    split
    · simp [h]
    · rfl
  covers := fun t k b m => by
    simp only [Space.own, space] at m
    split at m
    · rename_i v own row
      split at row
      · match k with
        | 0 | 1 | 2 => simp at row; obtain ⟨_, e⟩ := row; subst e; simp at m; simp [space, m]
        | k + 3 => simp at row
      · cases row
    · cases m
  left := fun i j c t ci cj _ => by
    have : ∀ c ∈ space.log, ∀ e ∈ c, e ≠ Entry.leave t := by simp [space]
    exact absurd rfl (this c (List.mem_of_getElem? ci) _ (List.mem_of_getElem? cj))

/-- A pull in full, in two chunks. -/
example : ∀ t k, Device.land (Device.land (fun _ _ => none) (chunk space [1] ones 50 0 (fullFrom 1)).1.ops)
    (chunk space [1] anywhere 50 0 (chunk space [1] ones 50 0 (fullFrom 1)).1.pos).1.ops t k = space.shown [1] t k :=
  complete (by decide) (.pulled ones 50 0 (full sound (by decide)) (by decide)) anywhere 50 0 (by decide)

theorem unwritten : Evolves space space where
  tables := rfl
  log := ⟨[], by simp⟩
  stays := fun _ h _ => ⟨h, rfl, rfl, fun _ => .inl rfl⟩
  leaves := fun _ h no => by simp [h] at no

/-- A device at the head that adds bucket 2. -/
example : Pulling [1, 2] space (sinceFrom 3 3 (fun _ => none) [2]) (space.shown [1]) :=
  onward (landed := [1]) unwritten sound (by decide) (by decide) (by simp) (by simp) (fun _ _ => rfl) (.inr fun _ => rfl) fun _ _ _ => rfl

/-- A device at the head goes on from there. -/
example : Pulling [1] space (restingAt 3) (space.shown [1]) := resting sound fun _ _ => rfl

example (c : Chunk) (spent : c.full ones = true) := enough (s := space) (sub := [1]) (cut := ones) (by simp [ones]) 50 (.inr spent)

example : over space [1] 60 (List.replicate 60 ones) (fullFrom 1) = true := ends 60 _ (by simp [Position.Subscribed, fullFrom]) (by decide) (by decide)

/-- Another row changed after row 0. -/
def later : Space := { space with log := space.log ++ [[.row 0 2 [1]]] }

/-- The chunk that sent row 0, full, goes past its second change and ends before the entry of row 2. -/
example : let c := (chunk later [1] ones 50 0 (sinceFrom 1 4 (fun _ => none) [])).1
    c.pos.at_ = 3 ∧ ∃ commit entry, later.log[c.pos.at_]? = some commit ∧ commit[c.pos.skip]? = some entry ∧
      ∀ t k bs, entry = .row t k bs → ¬ Sent c.ops t k ∧ later.synced t = true ∧ ∃ b ∈ bs, b ∈ [1] :=
  ⟨by decide, goes_on ones 50 0 (by simp [Position.Subscribed, sinceFrom]) (by decide) (Prod.ext rfl (by decide)) (by decide) (by decide)⟩

end Pull.Examples
