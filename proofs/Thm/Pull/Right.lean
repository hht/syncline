import Thm.Pull.Scan

/-!
# What a pull keeps true

Each row of the device is what the space shows it, or the pull still comes to it: its table is scanned later, or its entry in the log
lies ahead. This holds after each step of a chunk, so wherever one ends, and after each write between two chunks.
-/

namespace Pull

/-- What a space keeps true of its records. -/
structure Space.Sound (s : Space) : Prop where
  tables : ∀ t, s.synced t = true → t < s.tables ∧ s.since t ≤ s.log.length
  size : ∀ t k, s.size ≤ k → s.rows t k = none
  covers : ∀ t k, ∀ b ∈ s.own t k, s.covers t b = true
  /-- A table synced again after it left entered later. -/
  left : ∀ (i j : Nat) (c : List Entry) (t : Nat), s.log[i]? = some c → c[j]? = some (.leave t) → s.synced t = true → i + 1 < s.since t

/-- Whether entry `j` of the commit after version `i` lies ahead of a position. -/
def Ahead (p : Position) (i j : Nat) : Prop := p.at_ < i ∨ p.at_ = i ∧ p.skip ≤ j

/-- Whether an entry makes the walk bring the device to what the space shows it at a row. -/
def Brings (s : Space) (sub : List Nat) (r : Round) (version t k : Nat) : Entry → Prop
  | .row t' k' own => t' = t ∧ k' = k ∧ s.synced t = true ∧ (∃ b ∈ own, b ∈ sub) ∧ skipped s r t version = false
  | .leave t' => t' = t ∧ s.synced t = false

/-- Whether an entry ahead brings the device to what the space shows it at a row. -/
def Due (s : Space) (sub : List Nat) (p : Position) (t k : Nat) : Prop :=
  ∃ i j c e, s.log[i]? = some c ∧ c[j]? = some e ∧ Ahead p i j ∧ Brings s sub p.round (i + 1) t k e

/-- What the device holds at a row no entry ahead concerns, by how far the scan is. -/
def Settled (s : Space) (sub : List Nat) (p : Position) (t k : Nat) (held : Option Nat) : Prop :=
  match p.scan with
  | none => held = s.shown sub t k
  | some (t₀, at_) =>
    if t < t₀ then held = s.shown sub t k
    else match region s sub p.round t with
      | none => held = s.shown sub t k
      | some g =>
        if g.range.holds k = true then
          if t = t₀ ∧ at_.isSome then held = s.shown (passed g (at_.getD (0, 0)).1 (at_.getD (0, 0)).2 k) t k
          else g.drop = true ∨ held = s.shown g.held t k
        else held = s.shown sub t k

structure Position.Sound (p : Position) (s : Space) (sub : List Nat) : Prop where
  at_ : p.at_ ≤ s.log.length
  skip : p.skip = 0 ∨ p.at_ < s.log.length
  to : p.round.to ≤ s.log.length
  from_ : p.round.from_.all (· ≤ p.at_) = true
  ranges : ∀ t, s.tables ≤ t → p.round.ranges t = none
  added : p.round.added.Pairwise (· < ·) ∧ ∀ b ∈ p.round.added, b ∈ sub

/-- The device is as the position says. -/
def Right (s : Space) (sub : List Nat) (p : Position) (d : Device) : Prop :=
  p.Sound s sub ∧ ∀ t k, (s.synced t = true ∧ p.round.to < s.since t) ∨ Due s sub p t k ∨ Settled s sub p t k (d t k)

/-- What the lanes and the buckets held of a region are. -/
theorem region_spec {s : Space} {sub : List Nat} {r : Round} {t : Nat} {g : Region} (h : region s sub r t = some g)
    (sorted : sub.Pairwise (· < ·)) (added : r.added.Pairwise (· < ·) ∧ ∀ b ∈ r.added, b ∈ sub) :
    g.lanes.Pairwise (· < ·) ∧ (∀ b ∈ g.lanes, b ∈ sub) ∧ (∀ b ∈ g.held, b ∈ sub) ∧ (g.drop = true → g.held = []) ∧
    (s.synced t = true → ∀ b ∈ sub, s.covers t b = true → b ∈ g.lanes ∨ b ∈ g.held) := by
  unfold region at h
  split at h
  · cases h
    exact ⟨sorted.filter _, fun b m => (List.mem_filter.1 m).1, by simp, by simp, fun _ b m c => .inl (List.mem_filter.2 ⟨m, c⟩)⟩
  · split at h
    · split at h
      · cases h
        exact ⟨sorted.filter _, fun b m => (List.mem_filter.1 m).1, by simp, by simp, fun _ b m c => .inl (List.mem_filter.2 ⟨m, c⟩)⟩
      · rename_i not
        cases h
        exact ⟨.nil, by simp, by simp, by simp, fun y => absurd y not⟩
    · simp only at h
      split at h
      · cases h
        refine ⟨added.1.filter _, fun b m => added.2 b (List.mem_filter.1 m).1, fun b m => (List.mem_filter.1 m).1, by simp, fun _ b m c => ?_⟩
        by_cases new : b ∈ r.added
        · exact .inl (List.mem_filter.2 ⟨new, c⟩)
        · exact .inr (List.mem_filter.2 ⟨m, by simpa using new⟩)
      · cases h

/-- What a region holds is within what is shown to the subscription. -/
theorem passed_sub {sub : List Nat} {g : Region} (lanes : ∀ b ∈ g.lanes, b ∈ sub) (held : ∀ b ∈ g.held, b ∈ sub) (b₀ k₀ k : Nat) :
    ∀ b ∈ passed g b₀ k₀ k, b ∈ sub := fun b m => by
  rcases mem_passed.1 m with h | h
  · exact held b h
  · exact lanes b h.1

/-- Settled is about what the space shows, so it stays when that and the regions do. -/
theorem Settled.congr {s s' : Space} {sub : List Nat} {p : Position} {t k : Nat} {held : Option Nat} (h : Settled s sub p t k held)
    (region_ : region s' sub p.round t = region s sub p.round t) (sorted : sub.Pairwise (· < ·)) (sound : p.Sound s sub)
    (same : ∀ bs : List Nat, (∀ b ∈ bs, b ∈ sub) → s'.shown bs t k = s.shown bs t k) : Settled s' sub p t k held := by
  unfold Settled at h ⊢
  rw [region_]
  have all := same sub fun _ m => m
  split
  · rename_i none_; simp only [none_] at h; rw [h, all]
  · rename_i t₀ at_ some_
    simp only [some_] at h
    split
    · rename_i low; simp only [low, ite_true] at h; rw [h, all]
    · rename_i low
      simp only [low, ite_false] at h
      split
      · rename_i none_; simp only [none_] at h; rw [h, all]
      · rename_i g some_
        simp only [some_] at h
        obtain ⟨_, lanes, held_, _, _⟩ := region_spec some_ sorted sound.added
        split
        · rename_i inside
          simp only [inside, ite_true] at h
          split
          · rename_i here; rw [ite_eq_left here] at h; rw [h, same _ (passed_sub lanes held_ _ _ k)]
          · rename_i here; rw [ite_eq_right here] at h; exact h.imp_right fun h => by rw [h, same _ held_]
        · rename_i inside; rw [ite_eq_right inside] at h; rw [h, all]

/-- Writes, and deployments of other tables or rules, between two chunks. -/
structure Evolves (s s' : Space) : Prop where
  tables : s'.tables = s.tables
  log : ∃ new, s'.log = s.log ++ new
  /-- A table that did not enter anew was in sync with the same rules, and an entry names each row changed, one for each bucket the row was
  or is in. -/
  stays : ∀ t, s'.synced t = true → s'.since t ≤ s.log.length →
    s.synced t = true ∧ s'.since t = s.since t ∧ s'.covers t = s.covers t ∧
    ∀ k, s'.rows t k = s.rows t k ∨ ∀ b, b ∈ s.own t k ∨ b ∈ s'.own t k →
      ∃ (i j : Nat) (c : List Entry) (own : List Nat), s.log.length ≤ i ∧ s'.log[i]? = some c ∧ c[j]? = some (Entry.row t k own) ∧ b ∈ own
  leaves : ∀ t, s.synced t = true → s'.synced t = false →
    ∃ (i j : Nat) (c : List Entry), s.log.length ≤ i ∧ s'.log[i]? = some c ∧ c[j]? = some (Entry.leave t)

theorem Position.Sound.ahead {p : Position} {s : Space} {sub : List Nat} (h : p.Sound s sub) {i j : Nat} (new : s.log.length ≤ i) :
    Ahead p i j := by
  have := h.at_
  rcases h.skip with e | e <;> unfold Ahead <;> omega

theorem Evolves.kept {s s' : Space} (h : Evolves s s') {i : Nat} {c : List Entry} (e : s.log[i]? = some c) : s'.log[i]? = some c := by
  obtain ⟨new, eq⟩ := h.log
  rw [eq, List.getElem?_append_left (List.getElem?_eq_some_iff.1 e).1]
  exact e

/-- What is written between two chunks leaves the device as the position says. -/
theorem Right.evolves {s s' : Space} {sub : List Nat} {p : Position} {d : Device} (h : Right s sub p d) (sorted : sub.Pairwise (· < ·))
    (writes : Evolves s s') : Right s' sub p d := by
  obtain ⟨sound, rows⟩ := h
  have grows : s.log.length ≤ s'.log.length := by obtain ⟨new, eq⟩ := writes.log; simp [eq]
  refine ⟨⟨Nat.le_trans sound.at_ grows, ?_, Nat.le_trans sound.to grows, sound.from_, writes.tables ▸ sound.ranges, sound.added⟩, ?_⟩
  · exact sound.skip.imp_right fun h => Nat.lt_of_lt_of_le h grows
  intro t k
  by_cases synced' : s'.synced t = true
  · by_cases entered : p.round.to < s'.since t
    · exact .inl ⟨synced', entered⟩
    right
    have old := Nat.le_trans (Nat.le_of_not_lt entered) sound.to
    obtain ⟨synced, since, covers, changes⟩ := writes.stays t synced' old
    have scans : p.round.scans s' t = p.round.scans s t := by simp [Round.scans, synced, synced', since]
    have region_ : region s' sub p.round t = region s sub p.round t := by simp [region, scans, synced, synced', covers]
    have settled : (∀ bs : List Nat, (∀ b ∈ bs, b ∈ sub) → s'.shown bs t k = s.shown bs t k) →
        Due s' sub p t k ∨ Settled s' sub p t k (d t k) := fun same => by
      rcases rows t k with ⟨_, late⟩ | due | settled
      · exact absurd (since ▸ late) entered
      · obtain ⟨i, j, c, e, ic, je, ahead, brings⟩ := due
        refine .inl ⟨i, j, c, e, writes.kept ic, je, ahead, ?_⟩
        cases e with
        | row => simpa [Brings, synced, synced', skipped, scans, since] using brings
        | leave => simp [Brings, synced] at brings
      · exact .inr (settled.congr region_ sorted sound same)
    rcases changes k with same | changed
    · exact settled fun bs _ => by simp [Space.shown, synced, synced', same]
    · by_cases meets : ∃ b, (b ∈ s.own t k ∨ b ∈ s'.own t k) ∧ b ∈ sub
      · obtain ⟨b, is, m⟩ := meets
        obtain ⟨i, j, c, own, new, ic, je, mem⟩ := changed b is
        refine .inl ⟨i, j, c, _, ic, je, sound.ahead new, rfl, rfl, synced', ⟨b, mem, m⟩, ?_⟩
        simp only [skipped, Bool.and_eq_false_iff, decide_eq_false_iff_not]
        omega
      · refine settled fun bs within => ?_
        rw [shown_none fun b m n => meets ⟨b, .inr m, within b n⟩, shown_none fun b m n => meets ⟨b, .inl m, within b n⟩]
  · right
    have off : s'.synced t = false := by simpa using synced'
    by_cases synced : s.synced t = true
    · obtain ⟨i, j, c, new, ic, je⟩ := writes.leaves t synced off
      exact .inl ⟨i, j, c, _, ic, je, sound.ahead new, rfl, off⟩
    · have was : s.synced t = false := by simpa using synced
      rcases rows t k with ⟨y, _⟩ | due | settled
      · exact absurd y synced
      · obtain ⟨i, j, c, e, ic, je, ahead, brings⟩ := due
        refine .inl ⟨i, j, c, e, writes.kept ic, je, ahead, ?_⟩
        cases e with
        | row => simp [Brings, was] at brings
        | leave => exact ⟨brings.1, off⟩
      · refine .inr (settled.congr ?_ sorted sound fun bs _ => by simp [Space.shown, was, off])
        simp [region, Round.scans, was, off]

end Pull
