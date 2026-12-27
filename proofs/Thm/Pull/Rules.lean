import Thm.Pull.Ends
import Thm.Pull.Sent
import Thm.Pull.Steps

/-!
# The rules of a chunked pull, as theorems

1. A device ends with just what the space shows it (`complete`), wherever each chunk ends, whatever is written or deployed between chunks,
   and whether it pulls in full (`full`), from the version it holds, with buckets added or ranges of keys to have
   again (`onward`), or goes on from where its last pull ended (`resting`).
2. A chunk sends a row once, unless it dropped the row's table since (`once`).
3. Every chunk gets further, so a pull ends once writes pause, wherever its chunks end (`ends`). And a chunk full of characters ends, in the
   log, only before what it has not sent, so a row changed again and again is sent once per chunk and holds nothing up (`goes_on`).
4. A chunk that holds its characters or has read its rows sends nothing more (`enough`).

Taken as given: a space's records are as `Space.Sound` and `Evolves` say, which the test checks of a real one; no column leaves a table;
a cursor brings back the position it was made of, or is refused, as when commits it still needs were cut from the log or a recovery took
back what it had seen; and each chunk is read from the space as it is, or was no earlier than the chunk before. A cached chunk of a shared
space can be older: the device refuses it by the versions it has seen, which `model/Shared.tla` covers. How many rows a chunk reads is left
open: it may end for them after any step past its first.
-/

namespace Pull

variable {s s' : Space} {sub : List Nat}

/-- A device with a pull under way: what the space holds, where the pull stands, and what the device holds. Chunks end anywhere, and the
space is written to between them. -/
inductive Pulling (sub : List Nat) : Space → Position → Device → Prop where
  | begun {s : Space} {p : Position} {d : Device} : s.Sound → Right s sub p d → Pulling sub s p d
  | written {s s' : Space} {p : Position} {d : Device} : Pulling sub s p d → Evolves s s' → s'.Sound → Pulling sub s' p d
  | pulled {s : Space} {p : Position} {d : Device} (cut : Cut) (fuel before : Nat) : Pulling sub s p d →
      (chunk s sub cut fuel before p).2 = false →
      Pulling sub s (chunk s sub cut fuel before p).1.pos (d.land (chunk s sub cut fuel before p).1.ops)

theorem Pulling.right (sorted : sub.Pairwise (· < ·)) {p : Position} {d : Device} (h : Pulling sub s p d) : s.Sound ∧ Right s sub p d := by
  induction h with
  | begun sound right => exact ⟨sound, right⟩
  | written _ writes sound ih => exact ⟨sound, ih.2.evolves sorted writes⟩
  | @pulled s p d cut fuel before _ more ih =>
    refine ⟨ih.1, ?_⟩
    have := steps_right (cut := cut) sorted ih.1 fuel (d₀ := d) (c := ⟨[], [], 0, before, false, p⟩) ⟨ih.2, by simp⟩
    unfold chunk at more ⊢
    simpa [more] using this

theorem Pulling.subscribed (sorted : sub.Pairwise (· < ·)) {p : Position} {d : Device} (h : Pulling sub s p d) : p.Subscribed sub :=
  (h.right sorted).2.1.added.2

/-- Rule 1: the chunk that ends a pull leaves the device with what the space then shows it. -/
theorem complete (sorted : sub.Pairwise (· < ·)) {p : Position} {d : Device} (h : Pulling sub s p d) (cut : Cut) (fuel before : Nat)
    (done : (chunk s sub cut fuel before p).2 = true) :
    ∀ t k, d.land (chunk s sub cut fuel before p).1.ops t k = s.shown sub t k := by
  obtain ⟨sound, right⟩ := h.right sorted
  have := steps_right (cut := cut) sorted sound fuel (d₀ := d) (c := ⟨[], [], 0, before, false, p⟩) ⟨right, by simp⟩
  unfold chunk at done ⊢
  simpa [done] using this

/-- Where a pull in full starts, up to version `to`. -/
def fullFrom (to : Nat) : Position := ⟨⟨none, to, true, fun _ => none, []⟩, some (0, none), to, 0⟩

/-- Rule 1: a pull in full starts right, the device holding nothing. -/
theorem full (sound : s.Sound) {to : Nat} (within : to ≤ s.log.length) : Pulling sub s (fullFrom to) fun _ _ => none := by
  refine .begun sound ⟨⟨within, .inl rfl, within, rfl, fun _ _ => rfl, .nil, by simp [fullFrom]⟩, fun t k => ?_⟩
  by_cases synced : s.synced t = true
  · by_cases late : to < s.since t
    · exact .inl ⟨synced, late⟩
    · have scans : (fullFrom to).round.scans s t = true := by
        simp [Round.scans, fullFrom, synced, Nat.le_of_not_lt late]
      have empty : s.shown [] t k = none := shown_none (by simp)
      refine .inr (.inr ?_)
      simp only [Settled, region, scans]
      simp [fullFrom, Range.holds, Range.whole, empty]
  · have empty : s.shown sub t k = none := by simp [Space.shown, synced]
    refine .inr (.inr ?_)
    simp [Settled, fullFrom, region, Round.scans, synced, empty]

/-- Where a pull from version `at_` starts, up to `to`, for a device newly subscribed to `added` or asking to have `ranges` again. -/
def sinceFrom (at_ to : Nat) (ranges : Nat → Option Range) (added : List Nat) : Position :=
  ⟨⟨some at_, to, false, ranges, added⟩, some (0, none), at_, 0⟩

/-- Where the next pull goes on from once one ended at version `at_`. -/
def restingAt (at_ : Nat) : Position := ⟨⟨some at_, at_, false, fun _ => none, []⟩, none, at_, 0⟩

/-- Rule 1: a device shown the space as it is goes on right from its version, whatever is written after. -/
theorem resting (sound : s.Sound) {d : Device} (holds : ∀ t k, d t k = s.shown sub t k) : Pulling sub s (restingAt s.log.length) d :=
  .begun sound ⟨⟨Nat.le_refl _, .inl rfl, Nat.le_refl _, by simp [restingAt], fun _ _ => rfl, .nil, by simp [restingAt]⟩,
    fun t k => .inr (.inr (by simp [Settled, restingAt, holds]))⟩

/-- A table's rows out of the ranges to have again. -/
def Out (ranges : Nat → Option Range) (t k : Nat) : Prop := ∀ r, ranges t = some r → r.holds k = false

/-- Rule 1: a pull from a version starts right, for a device that holds what the space showed the buckets `landed` then, but for the
ranges it asks to have again, whatever was written since. -/
theorem onward {s₀ : Space} {landed added : List Nat} {ranges : Nat → Option Range} {d : Device} {to : Nat} (writes : Evolves s₀ s)
    (sound : s.Sound) (within : to ≤ s.log.length)
    (added_ : added.Pairwise (· < ·)) (parts : ∀ b, b ∈ sub ↔ b ∈ landed ∨ b ∈ added) (new : ∀ b ∈ added, b ∉ landed)
    (tables : ∀ t, s.tables ≤ t → ranges t = none) (either : added = [] ∨ ∀ t, ranges t = none)
    (holds : ∀ t k, Out ranges t k → d t k = s₀.shown landed t k) :
    Pulling sub s (sinceFrom s₀.log.length to ranges added) d := by
  have grows : s₀.log.length ≤ s.log.length := by obtain ⟨new, eq⟩ := writes.log; simp [eq]
  have p : (sinceFrom s₀.log.length to ranges added).Sound s sub :=
    ⟨grows, .inl rfl, within, by simp [sinceFrom], tables, added_, fun b m => (parts b).2 (.inr m)⟩
  refine .begun sound ⟨p, fun t k => ?_⟩
  by_cases synced : s.synced t = true
  · by_cases late : to < s.since t
    · exact .inl ⟨synced, late⟩
    right
    by_cases entered : s₀.log.length < s.since t
    · -- Entered since: scanned whole, dropped first
      have scans : (sinceFrom s₀.log.length to ranges added).round.scans s t = true := by
        simp [Round.scans, sinceFrom, synced, entered, Nat.le_of_not_lt late]
      refine .inr ?_
      simp only [Settled, region, scans]
      simp [sinceFrom, Range.holds, Range.whole]
    have scans : (sinceFrom s₀.log.length to ranges added).round.scans s t = false := by
      simp [Round.scans, sinceFrom, entered]
    obtain ⟨synced₀, since, covers, changes⟩ := writes.stays t synced (Nat.le_of_not_lt entered)
    -- What the device holds, as the space now shows it, once no entry names the row for the subscription
    have settled : (∀ bs : List Nat, (∀ b ∈ bs, b ∈ sub) → s₀.shown bs t k = s.shown bs t k) →
        Settled s sub (sinceFrom s₀.log.length to ranges added) t k (d t k) := fun same => by
      have was : Out ranges t k → d t k = s.shown landed t k := fun out =>
        (holds t k out).trans (same landed fun b m => (parts b).2 (.inl m))
      have scan : (sinceFrom s₀.log.length to ranges added).scan = some (0, none) := rfl
      simp only [Settled, scan, Nat.not_lt_zero, ite_false, Option.isSome_none, Bool.false_eq_true, and_false]
      split
      · rename_i none_
        simp only [region, scans, Bool.false_eq_true, ite_false] at none_
        split at none_
        · split at none_ <;> cases none_
        · rename_i no
          have out : Out ranges t k := fun r e => by simp only [sinceFrom] at no; rw [no] at e; cases e
          rw [was out]
          refine shown_congr fun _ => ⟨fun ⟨b, m, l⟩ => ⟨b, m, (parts b).2 (.inl l)⟩, fun ⟨b, m, l⟩ => ⟨b, m, ?_⟩⟩
          refine ((parts b).1 l).resolve_right fun a => ?_
          have : b ∈ added.filter (s.covers t) := List.mem_filter.2 ⟨a, sound.covers t k b m⟩
          simp only [synced, Bool.true_and] at none_
          split at none_
          · cases none_
          · rename_i empty
            have : added.filter (s.covers t) = [] := by simpa [sinceFrom] using empty
            simp_all
      · rename_i g some_
        simp only [region, scans, Bool.false_eq_true, ite_false] at some_
        split at some_
        · rename_i r asked
          simp only [synced, ite_true, Option.some.injEq] at some_
          subst some_
          simp only [sinceFrom] at asked ⊢
          by_cases in_ : r.holds k = true
          · simp [in_]
          · have none_ : added = [] := either.resolve_right fun no => by rw [no t] at asked; cases asked
            have out : Out ranges t k := fun r' e => by rw [asked] at e; cases e; simpa using in_
            simp only [in_, Bool.false_eq_true, ite_false]
            rw [was out]
            refine shown_congr fun _ => ?_
            simp only [parts, none_, List.not_mem_nil, or_false]
        · rename_i no
          have out : Out ranges t k := fun r e => by simp only [sinceFrom] at no; rw [no] at e; cases e
          split at some_
          · cases some_
            simp only [Range.holds, Range.whole, Option.all_none, Bool.and_self, ite_true, Bool.false_eq_true, false_or]
            rw [was out]
            refine shown_congr fun _ => ⟨fun ⟨b, m, l⟩ => ⟨b, m, ?_⟩, fun ⟨b, m, l⟩ => ⟨b, m, ?_⟩⟩
            · refine List.mem_filter.2 ⟨(parts b).2 (.inl l), ?_⟩
              have : b ∉ added := fun a => new b a l
              simpa [sinceFrom] using this
            · have ⟨m, a⟩ := List.mem_filter.1 l
              exact ((parts b).1 m).resolve_right (by simpa [sinceFrom] using a)
          · cases some_
    rcases changes k with same | changed
    · exact .inr (settled fun bs _ => by simp [Space.shown, synced, synced₀, same])
    · by_cases meets : ∃ b, (b ∈ s₀.own t k ∨ b ∈ s.own t k) ∧ b ∈ sub
      · obtain ⟨b, is, m⟩ := meets
        obtain ⟨i, j, c, own, new, ic, je, mem⟩ := changed b is
        refine .inl ⟨i, j, c, _, ic, je, ?_, rfl, rfl, synced, ⟨b, mem, m⟩, by simp [skipped, scans]⟩
        rcases Nat.lt_or_eq_of_le new with h | h
        · exact .inl h
        · exact .inr ⟨h, Nat.zero_le _⟩
      · refine .inr (settled fun bs within => ?_)
        rw [shown_none fun b m n => meets ⟨b, .inl m, within b n⟩, shown_none fun b m n => meets ⟨b, .inr m, within b n⟩]
  · right
    have off : s.synced t = false := by simpa using synced
    by_cases was : s₀.synced t = true
    · obtain ⟨i, j, c, new, ic, je⟩ := writes.leaves t was off
      refine .inl ⟨i, j, c, _, ic, je, ?_, rfl, off⟩
      rcases Nat.lt_or_eq_of_le new with h | h
      · exact .inl h
      · exact .inr ⟨h, Nat.zero_le _⟩
    · refine .inr ?_
      have empty : s.shown sub t k = none := by simp [Space.shown, off]
      have scans : (sinceFrom s₀.log.length to ranges added).round.scans s t = false := by simp [Round.scans, off]
      cases asked : ranges t with
      | none =>
        have : d t k = none := by rw [holds t k fun r e => by rw [asked] at e; cases e]; simp [Space.shown, was]
        have no : region s sub (sinceFrom s₀.log.length to ranges added).round t = none := by
          simp only [region, scans]; simp [sinceFrom, asked, off]
        simp only [Settled, no]
        simp [sinceFrom, this, empty]
      | some r =>
        have has : region s sub (sinceFrom s₀.log.length to ranges added).round t = some ⟨.whole, [], true, []⟩ := by
          simp only [region, scans]; simp [sinceFrom, asked, off]
        simp only [Settled, has]
        simp [sinceFrom, Range.holds, Range.whole]

/-- Rule 2: a chunk never sends a row it sent, unless it dropped the row's table between. -/
theorem once (cut : Cut) (fuel before : Nat) (p : Position) : Once (chunk s sub cut fuel before p).1.ops :=
  (steps_tracks fuel ⟨fun _ _ ⟨_, _, _, eq, _⟩ => by simp at eq, fun _ _ _ _ _ eq => by simp at eq⟩).once

/-- Whether a pull ends within chunks that end as given, nothing being written between them. -/
def over (s : Space) (sub : List Nat) (fuel : Nat) : List Cut → Position → Bool
  | [], _ => false
  | cut :: cuts, p => (chunk s sub cut fuel 0 p).2 || over s sub fuel cuts (chunk s sub cut fuel 0 p).1.pos

/-- Rule 3: a pull ends within a number of chunks known from where it stands. -/
theorem ends (fuel : Nat) : ∀ (cuts : List Cut) {p : Position}, p.Subscribed sub → left s sub p < fuel → left s sub p < cuts.length →
    over s sub fuel cuts p = true
  | [], _, _, _, h => by cases h
  | cut :: cuts, p, added, enough, many => by
    unfold over
    rcases steps_further (cut := cut) fuel (c := ⟨[], [], 0, 0, false, p⟩) added enough with done | ⟨_, less, added', _⟩
    · simp [chunk, done]
    · have less := less rfl
      simp only [List.length_cons] at many
      have := ends fuel cuts added' (by simp only at less; omega) (by simp only at less; omega)
      simp only [chunk, this, Bool.or_true]

/-- Rule 3: a chunk that ends in the log, but not for the rows it read, ends before an entry that sends something it has not sent. -/
theorem goes_on (cut : Cut) (fuel before : Nat) {p : Position} (added : p.Subscribed sub) (enough : left s sub p < fuel) {c : Chunk}
    (more : chunk s sub cut fuel before p = (c, false)) (log : c.pos.scan = none) (unread : c.read cut = false) :
    ∃ commit entry, s.log[c.pos.at_]? = some commit ∧ commit[c.pos.skip]? = some entry ∧
      ∀ t k bs, entry = .row t k bs → ¬ Sent c.ops t k ∧ s.synced t = true ∧ ∃ b ∈ bs, b ∈ sub := by
  have tracks := steps_tracks (s := s) (sub := sub) (cut := cut) fuel (c := ⟨[], [], 0, before, false, p⟩)
    ⟨fun _ _ ⟨_, _, _, eq, _⟩ => by simp at eq, fun _ _ _ _ _ eq => by simp at eq⟩
  have further := steps_further (cut := cut) fuel (c := ⟨[], [], 0, before, false, p⟩) added enough
  unfold chunk at more
  rw [more] at tracks further
  obtain ⟨_, _, _, c₀, stop⟩ := further.resolve_left (by simp)
  unfold step at stop
  split at stop
  · -- A scan that ends a chunk is not over
    rename_i scan
    unfold scanStep at stop
    split at stop
    · cases stop
    split at stop
    · cases stop
    simp only at stop
    split at stop
    · split at stop
      · cases stop; rw [scan] at log; cases log
      · cases stop
    · split at stop
      · cases stop
        split at log
        · rw [scan] at log; cases log
        · cases log
      · cases stop
  · unfold tailStep at stop
    split at stop
    · simp only at stop
      split at stop
      · cases stop; cases log
      · cases stop
    rename_i commit here
    split at stop
    · rename_i read
      cases stop
      simp [unread] at read
    split at stop
    · cases stop
    rename_i entry at_entry
    split at stop
    · rename_i none_
      cases stop
      refine ⟨commit, entry, here, at_entry, fun t k bs e => ?_⟩
      subst e
      simp only [entryStep] at none_
      split at none_
      · cases none_
      rename_i sends
      simp only [Bool.or_eq_true, not_or, Bool.not_eq_true', Bool.not_eq_true] at sends
      obtain ⟨⟨⟨_, synced⟩, new⟩, meets⟩ := sends
      refine ⟨fun was => ?_, by simpa using synced, by simpa using meets⟩
      have := tracks.sent t k was
      simp [this] at new
    · cases stop

/-- What a step does for a chunk that got somewhere and holds its characters, or has read its rows: nothing is sent, and it stays so. -/
theorem step_enough {cut : Cut} (reads : ∀ n, cut.stop n = true → cut.stop (n + 1) = true) {c : Chunk}
    (spent : c.read cut = true ∨ c.full cut = true) :
    (step s sub cut c).chunk.ops = c.ops ∧
    ∀ c', step s sub cut c = .on c' → c'.read cut = true ∨ c'.full cut = true := by
  have more (c' : Chunk) (moved : c'.moved = c.moved ∨ c'.moved = true) (chars : c'.chars = c.chars) (steps : c'.steps = c.steps + 1) :
      c'.read cut = true ∨ c'.full cut = true := by
    simp only [Chunk.read, Chunk.full, Bool.and_eq_true, decide_eq_true_eq] at spent ⊢
    have : c'.moved = true := by rcases moved with e | e; rw [e]; exact spent.elim (·.1) (·.1); exact e
    rcases spent with h | h
    · exact .inl ⟨this, steps ▸ reads _ h.2⟩
    · exact .inr ⟨this, chars ▸ h.2⟩
  have both : (c.read cut || c.full cut) = true := by simpa using spent
  unfold step
  split
  · rename_i t at_ _
    unfold scanStep
    split
    · exact ⟨rfl, fun _ e => by cases e; exact more _ (.inl rfl) rfl rfl⟩
    split
    · exact ⟨rfl, fun _ e => by cases e; exact more _ (.inl rfl) rfl rfl⟩
    rename_i g _
    simp only [both, Bool.and_true, ite_true]
    split
    · split
      · exact ⟨rfl, fun _ e => by cases e⟩
      · rename_i resumed
        have : (at_.isNone && g.drop) = false := by simp [Bool.eq_false_iff.2 resumed]
        simp only [this, Bool.false_eq_true, ite_false]
        exact ⟨rfl, fun _ e => by cases e; exact more _ (.inl rfl) rfl rfl⟩
    · exact ⟨by simp only [Step.chunk]; split <;> rfl, fun _ e => by cases e⟩
  · unfold tailStep
    split
    · simp only
      split
      · exact ⟨rfl, fun _ e => by cases e⟩
      · exact ⟨rfl, fun _ e => by cases e⟩
    rename_i commit _
    split
    · exact ⟨rfl, fun _ e => by cases e⟩
    rename_i unread
    split
    · exact ⟨rfl, fun _ e => by cases e; exact more _ (.inr rfl) rfl rfl⟩
    rename_i entry at_entry
    have inside := (List.getElem?_eq_some_iff.1 at_entry).1
    have full : c.full cut = true := spent.resolve_left fun read => unread (by simp [read, inside])
    split
    · exact ⟨rfl, fun _ e => by cases e⟩
    rename_i c' eq
    have same : c' = c := by
      unfold entryStep at eq
      split at eq <;>
      · split at eq
        · cases eq; rfl
        · simp at eq
    subst same
    exact ⟨rfl, fun _ e => by cases e; exact more _ (.inr rfl) rfl rfl⟩

/-- Rule 4: from when a chunk that got somewhere holds its characters or has read its rows, it sends nothing more. -/
theorem enough {cut : Cut} (reads : ∀ n, cut.stop n = true → cut.stop (n + 1) = true) : ∀ (fuel : Nat) {c : Chunk},
    c.read cut = true ∨ c.full cut = true → (steps s sub cut fuel c).1.ops = c.ops
  | 0, _, _ => rfl
  | fuel + 1, c, spent => by
    obtain ⟨same, still⟩ := step_enough (s := s) (sub := sub) reads spent
    unfold steps
    split
    · rename_i c' eq
      rw [eq] at same
      rw [enough reads fuel (still c' eq)]
      exact same
    · rename_i eq; rw [eq] at same; exact same
    · rename_i eq; rw [eq] at same; exact same

end Pull
