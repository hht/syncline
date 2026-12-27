import Spec.Cached
import Thm.Cached.Older

/-!
# The rules of landing chunks that may come from a cache, as theorems

1. The rows of a device are always just what the space showed its subscription at the version the device holds, whichever copies it got,
   computed at whatever versions, in whatever order, through any writes and deployments, and through rows pushed to it from any version up
   to its own (`right`).
2. A device never goes back to an earlier version (`never_back`), and lands no chunk with one computed later (`lands_late`).
3. A last chunk computed at or after the version asked for lands, and brings the device to what it heard of (`floored`), so a pull whose
   last chunk came too old is over once a last chunk answers the request made after it.

Taken as given: the states of the space follow each other as `Pull.Evolves` says; a position is answered only by a state that had the
versions it holds, others refusing it (`Known`); a shard sends rows only of commits that changed nothing but rows (`Keyed`), and all of
those after their base, as proven of pushes; and a copy older than a request asks for is not cached for it.
-/

namespace Cached

open Pull (Entry Op Position Space Cut Device Right Evolves Pulling)

/-- The states of a space by version. -/
structure History (H : Nat → Space) : Prop where
  sound : ∀ v, (H v).Sound
  grows : ∀ u v, u ≤ v → Evolves (H u) (H v)
  version : ∀ v, (H v).log.length = v

/-- A state had the versions a position holds. -/
def Known (p : Position) (u : Nat) : Prop := p.at_ ≤ u ∧ (p.skip = 0 ∨ p.at_ < u) ∧ p.round.to ≤ u

/-- Where a state computes a chunk from, for a device and a subscription: the position the chunks kept aside lead to; or, with none, the
start of a pull in full, or, if the device's buckets are all among them, of one from its version. -/
inductive From (m : Mirror) (u : Nat) (sub : List Nat) : Position → Prop where
  | goes_on {g : Stage} : m.kept sub = some g → Known g.next u → From m u sub g.next
  | full (to : Nat) : m.kept sub = none → to ≤ u → (∀ v, m.version = some v → v ≤ u) → From m u sub (Pull.fullFrom to)
  | since (v to : Nat) (added : List Nat) : m.kept sub = none → m.version = some v → v ≤ to → to ≤ u →
      added.Pairwise (· < ·) → (∀ b, b ∈ sub ↔ b ∈ m.sub ∨ b ∈ added) → (∀ b ∈ added, b ∉ m.sub) →
      From m u sub (Pull.sinceFrom v to (fun _ => none) added)

/-- Whether every commit after a version only changed rows: a shard sends no rows of others, such as of changed bucket rules. -/
structure Keyed (s : Space) (base : Nat) : Prop where
  since : ∀ t, s.synced t = true → s.since t ≤ base
  stays : ∀ c ∈ s.log.drop base, ∀ t, Entry.leave t ∉ c

/-- What a device can come to: copies computed at any versions, pushes, and dropping its version to have every row again. -/
inductive Reached (H : Nat → Space) : Mirror → Prop where
  | start : Reached H ⟨fun _ _ => none, none, [], none⟩
  | took {m : Mirror} {p : Position} {sub : List Nat} (u : Nat) (cut : Cut) (fuel before : Nat) : Reached H m → sub.Pairwise (· < ·) →
      From m u sub p → Reached H (m.take (copy (H u) sub cut fuel before p))
  | pushed {m : Mirror} {v : Nat} (base w : Nat) : Reached H m → m.stage = none → m.version = some v → base ≤ v → v ≤ w → Keyed (H w) base →
      Reached H (m.take (push (H w) m.sub base))
  | dropped {m : Mirror} : Reached H m → Reached H { m with version := none, stage := none }

/-- What is true of a device: its rows are those of its version, and with the chunks kept aside right for every state as late as they are. -/
structure Holds (H : Nat → Space) (m : Mirror) : Prop where
  rows : ∀ v, m.version = some v → m.rows = (H v).shown m.sub
  stage : ∀ g, m.stage = some g → g.sub.Pairwise (· < ·) ∧ (∀ v, m.version = some v → v ≤ g.seen) ∧
    ∀ t, g.seen ≤ t → Right (H t) g.sub g.next ((m.under g.clears).land g.ops)

variable {H : Nat → Space}

/-- A chunk keeps a device right for the state it was computed from, and, the last one, leaves what that state shows. -/
theorem copy_right (h : History H) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) (cut : Cut) (fuel before : Nat) {p : Position}
    {d : Device} (right : Right (H u) sub p d) :
    Right (H u) sub (copy (H u) sub cut fuel before p).next (d.land (copy (H u) sub cut fuel before p).ops) ∧
    ((copy (H u) sub cut fuel before p).done = true → d.land (copy (H u) sub cut fuel before p).ops = (H u).shown sub) := by
  have pulling : Pulling sub (H u) p d := .begun (h.sound u) right
  unfold copy
  cases done : (Pull.chunk (H u) sub cut fuel before p).2 with
  | true =>
    have all := Pull.complete sorted pulling cut fuel before done
    simp only [done, ite_true]
    exact ⟨((Pull.resting (h.sound u) all).right sorted).2, fun _ => funext fun t => funext (all t)⟩
  | false =>
    simp only [done, Bool.false_eq_true, ite_false, false_implies, and_true]
    exact ((pulling.pulled cut fuel before done).right sorted).2

/-- What a chunk leads to is right for every state as late as it and the chunks before it. -/
theorem copy_later (h : History H) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) (cut : Cut) (fuel before : Nat) {p : Position}
    {d : Device} (known : p.Sound (H u) sub) {t : Nat} (late : u ≤ t) (right : Right (H t) sub p d) :
    Right (H t) sub (copy (H u) sub cut fuel before p).next (d.land (copy (H u) sub cut fuel before p).ops) :=
  right.older sorted (h.grows u t late) known fun _ e => (copy_right h sorted cut fuel before e).1

theorem Known.sound (h : History H) {p : Position} {u s : Nat} {sub : List Nat} (known : Known p u) (right : p.Sound (H s) sub) :
    p.Sound (H u) sub := by
  have tables : (H u).tables = (H s).tables := by
    rcases Nat.le_total u s with le | le
    · exact (h.grows u s le).tables.symm
    · exact (h.grows s u le).tables
  exact ⟨by rw [h.version]; exact known.1, by rw [h.version]; exact known.2.1, by rw [h.version]; exact known.2.2, right.from_,
    tables ▸ right.ranges, right.added⟩

/-- The rows and position a chunk computed for a device goes on from: with those kept aside, or from the start of a pull. -/
theorem From.right (h : History H) {m : Mirror} (holds : Holds H m) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) {p : Position}
    (from_ : From m u sub p) : p.Sound (H u) sub ∧ ∀ t, u ≤ t → (∀ g, m.kept sub = some g → g.seen ≤ t) →
    Right (H t) sub p (match m.kept sub with | some g => (m.under g.clears).land g.ops | none => m.under p.round.cleared) := by
  cases from_ with
  | @goes_on g kept known =>
    obtain ⟨is, same⟩ := Option.filter_eq_some_iff.1 kept
    have same : g.sub = sub := by simpa using same
    obtain ⟨_, _, right⟩ := holds.stage g is
    rw [same] at right
    refine ⟨known.sound h (right g.seen (Nat.le_refl _)).1, fun t _ late => ?_⟩
    simp only [kept]
    exact right t (late g kept)
  | full to kept low _ =>
    have right (t : Nat) (late : u ≤ t) : Right (H t) sub (Pull.fullFrom to) fun _ _ => none :=
      ((Pull.full (h.sound t) (by rw [h.version]; omega)).right sorted).2
    refine ⟨(right u (Nat.le_refl _)).1, fun t late _ => ?_⟩
    simp only [kept, Mirror.under, Pull.fullFrom, ite_true]
    exact right t late
  | since v to added kept version low high adds parts new =>
    have right (t : Nat) (late : u ≤ t) : Right (H t) sub (Pull.sinceFrom v to (fun _ => none) added) m.rows := by
      have := ((Pull.onward (landed := m.sub) (ranges := fun _ => none) (d := m.rows) (to := to) (h.grows v t (by omega)) (h.sound t)
        (by rw [h.version]; omega) adds parts new (fun _ _ => rfl) (.inr fun _ => rfl) fun x k _ => by rw [holds.rows v version]).right sorted).2
      rwa [h.version] at this
    refine ⟨(right u (Nat.le_refl _)).1, fun t late _ => ?_⟩
    simp only [kept, Mirror.under, Pull.sinceFrom, Bool.false_eq_true, ite_false]
    exact right t late

theorem From.version {m : Mirror} (holds : Holds H m) {u : Nat} {sub : List Nat} {p : Position} (from_ : From m u sub p) {v : Nat}
    (is : m.version = some v) : (∃ g, m.kept sub = some g ∧ v ≤ g.seen) ∨ m.kept sub = none ∧ v ≤ u := by
  cases from_ with
  | @goes_on g kept _ => exact .inl ⟨g, kept, (holds.stage g (Option.filter_eq_some_iff.1 kept).1).2.1 v is⟩
  | full _ kept _ late => exact .inr ⟨kept, late v is⟩
  | since w _ _ kept version low high => rw [is] at version; cases version; exact .inr ⟨kept, by omega⟩

/-- A copy as the chunks kept aside take it in. -/
def Mirror.with (m : Mirror) (c : Copy) : Stage := match m.kept c.sub with
  | some g => ⟨c.sub, g.clears, g.ops ++ c.ops, c.next, max g.seen c.seen, c.done⟩
  | none => ⟨c.sub, c.clears, c.ops, c.next, c.seen, c.done⟩

theorem take_eq (m : Mirror) (c : Copy) : m.take c =
    if c.done && decide ((m.with c).seen ≤ c.seen) then ⟨(m.under (m.with c).clears).land (m.with c).ops, some c.seen, c.sub, none⟩
    else { m with stage := some (m.with c) } := rfl

theorem with_sub (m : Mirror) (c : Copy) : (m.with c).sub = c.sub := by unfold Mirror.with; split <;> rfl

/-- The chunks kept aside with one more: right for every state as late as all of them, and, the last one computed latest, just what its
state shows. -/
theorem with_right (h : History H) {m : Mirror} (holds : Holds H m) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) (cut : Cut)
    (fuel before : Nat) {p : Position} (from_ : From m u sub p) : let c := copy (H u) sub cut fuel before p
    u ≤ (m.with c).seen ∧ (∀ v, m.version = some v → v ≤ (m.with c).seen) ∧
    (∀ t, (m.with c).seen ≤ t → Right (H t) sub (m.with c).next ((m.under (m.with c).clears).land (m.with c).ops)) ∧
    (c.done = true → (m.with c).seen ≤ u → (m.under (m.with c).clears).land (m.with c).ops = (H u).shown sub) := by
  intro c
  obtain ⟨known, right⟩ := from_.right h holds sorted
  have version {v : Nat} := from_.version holds (v := v)
  have seen : c.seen = u := h.version u
  have for_ : c.sub = sub := rfl
  have later {t : Nat} {d : Device} (late : u ≤ t) (r : Right (H t) sub p d) : Right (H t) sub c.next (d.land c.ops) :=
    copy_later h sorted cut fuel before known late r
  have last {d : Device} (r : Right (H u) sub p d) : c.done = true → d.land c.ops = (H u).shown sub :=
    (copy_right h sorted cut fuel before r).2
  unfold Mirror.with
  rw [for_]
  cases kept : m.kept sub with
  | none =>
    simp only [kept] at right version ⊢
    rw [seen]
    exact ⟨Nat.le_refl _, fun v is => ((version is).resolve_left (by simp)).2,
      fun t late => later late (right t late (by simp)), fun done _ => last (right u (Nat.le_refl _) (by simp)) done⟩
  | some g =>
    simp only [kept, Option.some.injEq, forall_eq'] at right version ⊢
    rw [seen]
    refine ⟨Nat.le_max_right _ _, fun v is => ?_, fun t late => ?_, fun done low => ?_⟩
    · obtain ⟨g', e, le⟩ := (version is).resolve_right (by simp)
      subst e
      exact Nat.le_trans le (Nat.le_max_left _ _)
    · rw [Pull.land_append]
      exact later (by omega) (right t (by omega) (by omega))
    · rw [Pull.land_append]
      exact last (right u (Nat.le_refl _) (by omega)) done

theorem Holds.took (h : History H) {m : Mirror} (holds : Holds H m) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) (cut : Cut)
    (fuel before : Nat) {p : Position} (from_ : From m u sub p) : Holds H (m.take (copy (H u) sub cut fuel before p)) := by
  obtain ⟨_, version, right, last⟩ := with_right h holds sorted cut fuel before from_
  have seen : (copy (H u) sub cut fuel before p).seen = u := h.version u
  rw [take_eq]
  split
  · rename_i lands
    simp only [Bool.and_eq_true, decide_eq_true_eq] at lands
    rw [seen] at lands ⊢
    exact ⟨fun v is => (by cases is; exact last lands.1 lands.2), nofun⟩
  · refine ⟨holds.rows, fun g is => ?_⟩
    cases is
    rw [with_sub]
    exact ⟨sorted, version, right⟩

/-- Operations that each leave a row as `d'` has it leave every row they name so, and any other as it was. -/
theorem land_same {d d' : Device} {t k : Nat} (ops : List Op)
    (each : ∀ o ∈ ops, ∃ t k, o = (match d' t k with | some v => .put t k v | none => .del t k)) :
    d.land ops t k = d' t k ∨ d.land ops t k = d t k ∧ (match d' t k with | some v => Op.put t k v | none => .del t k) ∉ ops := by
  induction ops generalizing d with
  | nil => exact .inr ⟨rfl, by simp⟩
  | cons o rest ih =>
    obtain ⟨t', k', is⟩ := each o (by simp)
    have next := ih (d := d.apply o) fun o m => each o (by simp [m])
    have here : t = t' ∧ k = k' → d.apply o t k = d' t k := by
      rintro ⟨rfl, rfl⟩
      subst is
      cases e : d' t k <;> simp [Pull.Device.apply]
    have there : ¬(t = t' ∧ k = k') → d.apply o t k = d t k := by
      intro other
      subst is
      cases d' t' k' <;> simp [Pull.Device.apply, other]
    rcases next with same | ⟨kept, absent⟩
    · exact .inl same
    · by_cases at_ : t = t' ∧ k = k'
      · exact .inl (kept.trans (here at_))
      · refine .inr ⟨kept.trans (there at_), ?_⟩
        simp only [List.mem_cons, not_or]
        refine ⟨fun e => at_ ?_, absent⟩
        subst is
        cases a : d' t k <;> cases b : d' t' k' <;> simp [a, b] at e <;> first | exact ⟨e.1, e.2.1⟩ | exact e

/-- Rows pushed from a base at or before the version a device holds bring it to just what the space then shows. -/
theorem push_right (h : History H) {sub : List Nat} {base v w : Nat} (low : base ≤ v) (high : v ≤ w) (keyed : Keyed (H w) base) :
    Device.land ((H v).shown sub) (push (H w) sub base).ops = (H w).shown sub := by
  have grown := h.grows v w high
  funext t k
  have each : ∀ o ∈ (push (H w) sub base).ops, ∃ t k, o = (match (H w).shown sub t k with | some v => .put t k v | none => .del t k) := by
    intro o m
    simp only [push, List.mem_filterMap] at m
    obtain ⟨e, _, is⟩ := m
    cases e with
    | leave => simp at is
    | row t k own =>
      simp only [Option.ite_none_right_eq_some, Option.some.injEq] at is
      exact ⟨t, k, is.2.symm⟩
  rcases land_same (d := (H v).shown sub) (t := t) (k := k) _ each with same | ⟨kept, absent⟩
  · exact same
  · rw [kept]
    cases synced : (H w).synced t with
    | false =>
      cases before : (H v).synced t with
      | false => simp [Pull.Space.shown, synced, before]
      | true =>
        obtain ⟨i, j, c, late, at_, is⟩ := grown.leaves t before synced
        rw [h.version] at late
        refine absurd (List.mem_of_getElem? is) (keyed.stays c ?_ t)
        exact List.mem_of_getElem? (i := i - base) (by rw [List.getElem?_drop]; rwa [show base + (i - base) = i by omega])
    | true =>
      obtain ⟨before, _, _, rows⟩ := grown.stays t synced (by rw [h.version]; exact Nat.le_trans (keyed.since t synced) low)
      rcases rows k with same | named
      · simp [Pull.Space.shown, synced, before, same]
      · have hidden : ∀ b, b ∈ (H v).own t k ∨ b ∈ (H w).own t k → b ∉ sub := by
          intro b own mem
          obtain ⟨i, j, c, o, late, at_, is, holds⟩ := named b own
          rw [h.version] at late
          refine absent ?_
          simp only [push, List.mem_filterMap]
          refine ⟨.row t k o, List.mem_flatten.2 ⟨c, ?_, List.mem_of_getElem? is⟩, ?_⟩
          · exact List.mem_of_getElem? (i := i - base) (by rw [List.getElem?_drop]; rwa [show base + (i - base) = i by omega])
          · exact Option.ite_none_right_eq_some.2 ⟨List.any_eq_true.2 ⟨b, holds, by simpa using mem⟩, rfl⟩
        have none_ (s : Space) (all : ∀ b ∈ s.own t k, b ∉ sub) : s.shown sub t k = none := by
          unfold Pull.Space.shown
          split
          · unfold Pull.Space.own at all
            split
            · rename_i own is
              rw [is] at all
              exact ite_eq_right (by simpa using all)
            · rfl
          · rfl
        rw [none_ _ fun b m => hidden b (.inl m), none_ _ fun b m => hidden b (.inr m)]

theorem Holds.pushed (h : History H) {m : Mirror} (holds : Holds H m) {v base w : Nat} (idle : m.stage = none) (is : m.version = some v)
    (low : base ≤ v) (high : v ≤ w) (keyed : Keyed (H w) base) : m.take (push (H w) m.sub base) = ⟨(H w).shown m.sub, some w, m.sub, none⟩ := by
  have right := push_right h (sub := m.sub) low high keyed
  rw [← holds.rows v is] at right
  have all : m.with (push (H w) m.sub base) = ⟨m.sub, false, (push (H w) m.sub base).ops, Pull.restingAt (H w).log.length, w, true⟩ := by
    simp [Mirror.with, Mirror.kept, idle, push, h.version]
  rw [take_eq, all]
  simp only [Mirror.under, Bool.false_eq_true, ite_false, right]
  simp [push, h.version]

/-- Every state a device can come to holds. -/
theorem holds (h : History H) {m : Mirror} (reached : Reached H m) : Holds H m := by
  induction reached with
  | start => exact ⟨nofun, nofun⟩
  | took _ cut fuel before _ sorted from_ ih => exact ih.took h sorted cut fuel before from_
  | pushed base w _ idle is low high keyed ih =>
    rw [ih.pushed h idle is low high keyed]
    exact ⟨fun _ e => (by cases e; rfl), nofun⟩
  | dropped _ _ => exact ⟨nofun, nofun⟩

/-- Rule 1: the rows of a device are what the space showed its subscription at the version it holds. -/
theorem right (h : History H) {m : Mirror} (reached : Reached H m) {v : Nat} (is : m.version = some v) : m.rows = (H v).shown m.sub :=
  (holds h reached).rows v is

/-- Rule 2: a chunk leaves the version of a device as it was, or brings a later one, or the same. -/
theorem never_back (h : History H) {m : Mirror} (reached : Reached H m) {u : Nat} {sub : List Nat} (sorted : sub.Pairwise (· < ·)) (cut : Cut)
    (fuel before : Nat) {p : Position} (from_ : From m u sub p) {v : Nat} (is : m.version = some v) :
    ∃ w, (m.take (copy (H u) sub cut fuel before p)).version = some w ∧ v ≤ w := by
  obtain ⟨_, version, _, _⟩ := with_right h (holds h reached) sorted cut fuel before from_
  rw [take_eq]
  split
  · rename_i lands
    simp only [Bool.and_eq_true, decide_eq_true_eq] at lands
    exact ⟨_, rfl, Nat.le_trans (version v is) lands.2⟩
  · exact ⟨v, is, Nat.le_refl _⟩

/-- Rule 2: a chunk that lands was computed no earlier than any kept aside for its subscription. -/
theorem lands_late {m : Mirror} {c : Copy} (lands : (m.take c).stage = none) {g : Stage} (kept : m.kept c.sub = some g) :
    g.seen ≤ c.seen ∧ (m.take c).version = some c.seen := by
  rw [take_eq] at lands ⊢
  split at lands
  · rename_i late
    simp only [late, ite_true, and_true]
    simp only [Mirror.with, kept, Bool.and_eq_true, decide_eq_true_eq] at late
    omega
  · cases lands

/-- Rule 3: a last chunk computed at or after what the device asks for lands, at or after the version it heard of. -/
theorem floored {m : Mirror} {c : Copy} {heard : Option Nat} {n : Nat} (asks : m.floor heard = some n) (late : n ≤ c.seen)
    (done : c.done = true) : (m.take c).stage = none ∧ (m.take c).version = some c.seen ∧ ∀ w, heard = some w → w ≤ c.seen := by
  have both : (m.with c).seen ≤ c.seen ∧ ∀ w, heard = some w → w ≤ c.seen := by
    unfold Mirror.floor at asks
    split at asks
    · rename_i g is
      split at asks
      · cases asks
        refine ⟨?_, fun w e => by subst e; simp only [Option.getD_some] at late; omega⟩
        unfold Mirror.with
        split
        · rename_i g' kept
          have := (Option.filter_eq_some_iff.1 kept).1
          rw [is] at this
          cases this
          simp only; omega
        · exact Nat.le_refl _
      · cases asks
    · rename_i none_
      obtain ⟨e, _⟩ := Option.filter_eq_some_iff.1 asks
      subst e
      exact ⟨by simp [Mirror.with, Mirror.kept, none_], fun w e => by cases e; exact late⟩
  rw [take_eq]
  simp only [done, both.1, decide_true, Bool.and_self, ite_true, true_and]
  exact both.2

end Cached
