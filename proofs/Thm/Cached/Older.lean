import Thm.Pull.Rules

/-!
# A chunk computed from an older state

A device whose rows and position are right for the space now stays so when it takes a chunk computed from an earlier state, as long as that
state already had the versions the position holds: whatever changed since lies ahead in the log.
-/

namespace Pull

variable {u t : Space} {sub : List Nat} {p p' : Position}

/-- What is right of one row: `Right` is this of every row. -/
def RowRight (s : Space) (sub : List Nat) (p : Position) (x k : Nat) (held : Option Nat) : Prop :=
  (s.synced x = true ∧ p.round.to < s.since x) ∨ Due s sub p x k ∨ Settled s sub p x k held

theorem some_value (s : Space) (sub : List Nat) (p : Position) (x k : Nat) : ∃ held, RowRight s sub p x k held := by
  have : ∃ held, Settled s sub p x k held := by
    unfold Settled
    split
    · exact ⟨_, rfl⟩
    · split
      · exact ⟨_, rfl⟩
      · split
        · exact ⟨_, rfl⟩
        · split
          · split
            · exact ⟨_, rfl⟩
            · exact ⟨_, .inr rfl⟩
          · exact ⟨_, rfl⟩
  exact this.imp fun _ h => .inr (.inr h)

/-- What of a row changed from one state to a later one, by the log or by its table entering. -/
def Changed (u t : Space) (sub : List Nat) (x k : Nat) : Prop :=
  (t.synced x = true ∧ u.log.length < t.since x) ∨
  (∃ (i j : Nat) (c : List Entry) (own : List Nat), u.log.length ≤ i ∧ t.log[i]? = some c ∧ c[j]? = some (.row x k own) ∧
    t.synced x = true ∧ (∃ b ∈ own, b ∈ sub) ∧ t.since x ≤ u.log.length) ∨
  ∃ (i j : Nat) (c : List Entry), u.log.length ≤ i ∧ t.log[i]? = some c ∧ c[j]? = some (.leave x) ∧ t.synced x = false

/-- What changed since is still to come for any position the older state knew. -/
theorem Changed.ahead {x k : Nat} (h : Changed u t sub x k) (known : p.Sound u sub) (held : Option Nat) : RowRight t sub p x k held := by
  have low := known.to
  rcases h with ⟨synced, late⟩ | ⟨i, j, c, own, new, ic, je, synced, meets, since⟩ | ⟨i, j, c, new, ic, je, off⟩
  · exact .inl ⟨synced, by omega⟩
  · refine .inr (.inl ⟨i, j, c, _, ic, je, known.ahead new, rfl, rfl, synced, meets, ?_⟩)
    simp only [skipped, Bool.and_eq_false_iff, decide_eq_false_iff_not]
    omega
  · exact .inr (.inl ⟨i, j, c, _, ic, je, known.ahead new, rfl, off⟩)

/-- A row that did not change was right for the older state too. -/
theorem RowRight.back {x k : Nat} {held : Option Nat} (h : RowRight t sub p x k held) (writes : Evolves u t) (sorted : sub.Pairwise (· < ·))
    (sound : p.Sound t sub) (same : ¬ Changed u t sub x k) : RowRight u sub p x k held := by
  have earlier : ∀ {i : Nat} {c : List Entry}, i < u.log.length → t.log[i]? = some c → u.log[i]? = some c := fun low e => by
    obtain ⟨new, eq⟩ := writes.log
    rwa [eq, List.getElem?_append_left low] at e
  by_cases synced : t.synced x = true
  · have since_ : t.since x ≤ u.log.length := Nat.le_of_not_lt fun late => same (.inl ⟨synced, late⟩)
    obtain ⟨synced', since, covers, changes⟩ := writes.stays x synced since_
    have scans : p.round.scans u x = p.round.scans t x := by simp [Round.scans, synced, synced', since]
    have region_ : region u sub p.round x = region t sub p.round x := by simp [region, scans, synced, synced', covers]
    have shown : ∀ bs : List Nat, (∀ b ∈ bs, b ∈ sub) → u.shown bs x k = t.shown bs x k := fun bs within => by
      rcases changes k with e | changed
      · simp [Space.shown, synced, synced', e]
      · have meets : ∀ b, b ∈ u.own x k ∨ b ∈ t.own x k → b ∉ bs := fun b is m => by
          obtain ⟨i, j, c, own, new, ic, je, mem⟩ := changed b is
          exact same (.inr (.inl ⟨i, j, c, own, new, ic, je, synced, ⟨b, mem, within b m⟩, since_⟩))
        rw [shown_none fun b m => meets b (.inl m), shown_none fun b m => meets b (.inr m)]
    rcases h with ⟨_, late⟩ | ⟨i, j, c, e, ic, je, ahead, brings⟩ | settled
    · exact .inl ⟨synced', since ▸ late⟩
    · cases e with
      | leave => exact absurd brings.2 (by simp [synced])
      | row x' k' own =>
        obtain ⟨rfl, rfl, _, meets, skip⟩ := brings
        refine .inr (.inl ⟨i, j, c, _, earlier (Nat.lt_of_not_le fun new => ?_) ic, je, ahead, rfl, rfl, synced', meets, ?_⟩)
        · exact same (.inr (.inl ⟨i, j, c, own, new, ic, je, synced, meets, since_⟩))
        · simpa [skipped, scans, since] using skip
    · exact .inr (.inr (settled.congr region_ sorted sound shown))
  · have off : t.synced x = false := by simpa using synced
    have off' : u.synced x = false := by
      cases was : u.synced x with
      | false => rfl
      | true =>
        obtain ⟨i, j, c, new, ic, je⟩ := writes.leaves x was off
        exact absurd (.inr (.inr ⟨i, j, c, new, ic, je, off⟩)) same
    rcases h with ⟨y, _⟩ | ⟨i, j, c, e, ic, je, ahead, brings⟩ | settled
    · exact absurd y synced
    · cases e with
      | row => exact absurd brings.2.2.1 (by have := brings.1; subst this; simp [off])
      | leave x' =>
        obtain ⟨rfl, _⟩ := brings
        refine .inr (.inl ⟨i, j, c, _, earlier (Nat.lt_of_not_le fun new => ?_) ic, je, ahead, rfl, off'⟩)
        exact same (.inr (.inr ⟨i, j, c, new, ic, je, off⟩))
    · refine .inr (.inr (settled.congr ?_ sorted sound fun bs _ => by simp [Space.shown, off, off']))
      simp [region, Round.scans, off, off']

theorem land_append (d : Device) (a b : List Op) : d.land (a ++ b) = (d.land a).land b := by simp [Device.land]

/-- What operations leave of a row depends on what was there alone. -/
theorem Device.land_row {x k : Nat} : ∀ {ops : List Op} {d e : Device}, d x k = e x k → d.land ops x k = e.land ops x k
  | [], _, _, h => h
  | op :: ops, d, e, h => by
    refine Device.land_row (ops := ops) ?_
    cases op <;> simp only [Device.apply, h]

/-- Rows and a position right for a state stay so past operations that keep them right for an earlier one. -/
theorem Right.older {d : Device} {ops : List Op} (h : Right t sub p d) (sorted : sub.Pairwise (· < ·)) (writes : Evolves u t)
    (known : p.Sound u sub) (keeps : ∀ e, Right u sub p e → Right u sub p' (e.land ops)) : Right t sub p' (d.land ops) := by
  classical
  -- The device as the older state would have it: other only in rows changed since
  let e : Device := fun x k => if RowRight u sub p x k (d x k) then d x k else (some_value u sub p x k).choose
  have was : Right u sub p e := ⟨known, fun x k => by
    by_cases right : RowRight u sub p x k (d x k)
    · have : e x k = d x k := by simp [e, right]
      rw [this]; exact right
    · have : e x k = (some_value u sub p x k).choose := by simp [e, right]
      rw [this]; exact (some_value u sub p x k).choose_spec⟩
  have then_ := keeps e was
  have now := then_.evolves sorted writes
  refine ⟨now.1, fun x k => ?_⟩
  by_cases right : RowRight u sub p x k (d x k)
  · have same : d.land ops x k = e.land ops x k := Device.land_row (by simp [e, right])
    rw [same]; exact now.2 x k
  · have changed : Changed u t sub x k := Classical.byContradiction fun same =>
      right (RowRight.back (h.2 x k) writes sorted h.1 same)
    exact changed.ahead then_.1 _

end Pull
