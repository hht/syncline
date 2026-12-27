import Spec.Push

/-!
# The rules of pushing to a connection, as theorems

1. Rows sent hold every relevant change after their base up to their version (`complete`), whatever rounds and catch-ups come, in any
   order, late or twice, and whatever the shard forgot in between.
2. So a device holds every relevant change up to its cookie, however it lands messages and pulls, in any order (`nothing_lost`).
3. What a connection holds never goes back within an incarnation (`never_back`).
4. A round with rows that starts no later than what the connection holds costs no pull: it sends its rows, or nothing when none is
   relevant (`no_hint`).
5. Rows of a round that joins land on a device at any version from the last one pushed to its connection up to before the round's (`lands`),
   so what other subscriptions wrote before its last pull never costs it another.
6. What is news is told: a round sends its rows or a hint, each naming its version, or nothing only when the connection held everything
   before it and it holds nothing relevant (`told`); a catch-up sends a message naming its version, a hint unless the shared space
   answered (`caught_up`).

Not proven: that messages arrive, that a device behind hears of it (its token's expiry is the latest), and that rows past the size limits,
sent as a hint, are few. Taken as given: a round carries every row its versions changed, which the commit log it is read from holds.
-/

namespace Push

variable {relevant : Nat → Nat → Bool}

/-- Nothing relevant lies after the last version pushed up to the one it holds everything through. -/
def Sound (relevant : Nat → Nat → Bool) : Option Pushed → Prop
  | none => True
  | some p => p.last ≤ p.through ∧ ∀ v, p.last < v → v ≤ p.through → relevant p.incarnation v = false

/-- Rows that leave out no relevant change after their base up to their version; a hint holds none. -/
def Whole (relevant : Nat → Nat → Bool) : Message → Prop
  | .rows i base version c => ∀ v, base < v → v ≤ version → relevant i v = true → v ∈ c
  | .hint .. => True

theorem mem_changes {i base version v : Nat} :
    v ∈ changes relevant i base version ↔ base < v ∧ v ≤ version ∧ relevant i v = true := by
  simp only [changes, List.mem_filter, List.mem_range, Bool.and_eq_true, decide_eq_true_eq]
  exact ⟨fun ⟨a, b, c⟩ => ⟨b, by omega, c⟩, fun ⟨a, b, c⟩ => ⟨by omega, a, c⟩⟩

theorem push_sound {p : Option Pushed} (h : Sound relevant p) (r : Round) :
    Sound relevant (push relevant p r).2 ∧ ∀ m, (push relevant p r).1 = some m → Whole relevant m := by
  have pushed : Sound relevant (some ⟨r.incarnation, r.version, r.version⟩) :=
    ⟨Nat.le_refl _, fun v a b => absurd (Nat.lt_of_lt_of_le a b) (Nat.lt_irrefl _)⟩
  unfold push
  split
  · exact ⟨h, by simp⟩
  · rename_i isNews
    cases p with
    | none => exact ⟨pushed, by simp [Whole]⟩
    | some p =>
      dsimp only
      split
      · rename_i joined
        simp [joins] at joined
        obtain ⟨⟨same, base⟩, _⟩ := joined
        split
        · rename_i empty
          refine ⟨⟨?_, fun v a b => ?_⟩, by simp⟩
          · simp [news, same] at isNews
            exact Nat.le_of_lt (Nat.lt_of_le_of_lt h.1 isNews)
          · by_cases old : v ≤ p.through
            · exact h.2 v a old
            · have : v ∉ changes relevant r.incarnation r.base r.version := by simp [empty]
              simp only [mem_changes, not_and] at this
              have := this (by omega) b
              simpa [same] using this
        · rename_i c _
          refine ⟨pushed, fun m e => ?_⟩
          simp at e
          subst e
          intro v a b rel
          refine mem_changes.2 ⟨?_, b, rel⟩
          by_cases old : v ≤ p.through
          · have := h.2 v a old
            simp [same, rel] at this
          · omega
      · exact ⟨pushed, by simp [Whole]⟩

theorem catchUp_sound {p : Option Pushed} (h : Sound relevant p) (cookie i v : Nat) (answered : Bool) :
    Sound relevant (catchUp p cookie i v answered).2 ∧ ∀ m, (catchUp p cookie i v answered).1 = some m → Whole relevant m := by
  unfold catchUp
  split
  · exact ⟨h, by simp⟩
  · refine ⟨⟨Nat.le_refl _, fun w a b => absurd (Nat.lt_of_lt_of_le a b) (Nat.lt_irrefl _)⟩, fun m e => ?_⟩
    simp at e
    subst e
    split
    · intro w a b _; omega
    · trivial

theorem step_sound {p : Option Pushed} (h : Sound relevant p) (e : Event) :
    Sound relevant (step relevant p e).2 ∧ ∀ m, (step relevant p e).1 = some m → Whole relevant m := by
  cases e with
  | round r => exact push_sound h r
  | catchUp c i v a => exact catchUp_sound h c i v a

theorem play_whole {p : Option Pushed} (h : Sound relevant p) (events : List Event) :
    ∀ m ∈ play relevant p events, Whole relevant m := by
  induction events generalizing p with
  | nil => simp [play]
  | cons e rest ih =>
    intro m mem
    simp only [play, List.mem_append, Option.mem_toList] at mem
    rcases mem with sent | later
    · exact (step_sound h e).2 m sent
    · exact ih (step_sound h e).1 m later

/-- Rule 1: rows sent to a connection leave out no relevant change after their base, whatever came before. -/
theorem complete (relevant : Nat → Nat → Bool) (events : List Event) : ∀ m ∈ play relevant none events, Whole relevant m :=
  play_whole (p := none) True.intro events

/-- What a device can go through: any message of its connections, as often and in any order, and pulls, each to a version whose every
relevant change it then holds. -/
inductive Lives (relevant : Nat → Nat → Bool) : Device → Prop where
  | pulled (i cookie : Nat) (holds : Nat → Prop) : (∀ v, v ≤ cookie → relevant i v = true → holds v) → Lives relevant ⟨i, cookie, holds⟩
  | landed {d : Device} (events : List Event) (m : Message) : Lives relevant d → m ∈ play relevant none events → Lives relevant (d.land m)

/-- Rule 2: a device holds every relevant change up to its cookie. -/
theorem nothing_lost {d : Device} (h : Lives relevant d) : ∀ v, v ≤ d.cookie → relevant d.incarnation v = true → d.holds v := by
  induction h with
  | pulled _ _ _ all => exact all
  | @landed d events m _ sent ih =>
    have whole := complete relevant events m sent
    cases m with
    | hint => exact ih
    | rows i base version c =>
      simp only [Device.land]
      split
      · rename_i at_
        intro v le rel
        by_cases old : v ≤ d.cookie
        · exact Or.inl (ih v old rel)
        · exact Or.inr (whole v (by omega) le (at_.1 ▸ rel))
      · exact ih

/-- Rule 3: within an incarnation, what a connection holds never goes back. -/
theorem never_back (p : Pushed) (e : Event) :
    ∃ q, (step relevant (some p) e).2 = some q ∧ (q.incarnation = p.incarnation → p.through ≤ q.through) := by
  cases e with
  | round r =>
    simp only [step, push]
    split
    · exact ⟨p, rfl, fun _ => Nat.le_refl _⟩
    · rename_i isNews
      simp [news] at isNews
      by_cases joined : (joins p r && r.rows) = true
      · have same : p.incarnation = r.incarnation := by simp [joins] at joined; exact joined.1.1
        simp only [joined, ite_true]
        split
        · exact ⟨_, rfl, fun _ => Nat.le_of_lt (isNews same)⟩
        · exact ⟨_, rfl, fun _ => Nat.le_of_lt (isNews same)⟩
      · simp only [joined]
        exact ⟨_, rfl, fun same => Nat.le_of_lt (isNews same.symm)⟩
  | catchUp c i v a =>
    simp only [step, catchUp]
    split
    · exact ⟨p, rfl, fun _ => Nat.le_refl _⟩
    · rename_i isNews
      simp [news] at isNews
      exact ⟨_, rfl, fun same => Nat.le_of_lt (isNews same.symm)⟩

/-- Rule 4: rows starting no later than what the connection holds are never sent as a hint. -/
theorem no_hint (p : Pushed) (r : Round) (joined : joins p r = true) (rows : r.rows = true) (i v : Nat) :
    (push relevant (some p) r).1 ≠ some (.hint i v) := by
  simp only [push, joined, rows]
  split
  · simp
  · simp only [Bool.and_self, ite_true]
    split <;> simp

/-- Rule 5: rows of a round that joins land on a device anywhere from the last version pushed to its connection up to before the round's, as a
pull leaves it that landed what other subscriptions wrote since. -/
theorem lands {p : Pushed} {r : Round} {m : Message} (joined : joins p r = true) (rows : r.rows = true)
    (sent : (push relevant (some p) r).1 = some m) {d : Device} (same : d.incarnation = p.incarnation) (low : p.last ≤ d.cookie)
    (high : d.cookie < r.version) : (d.land m).cookie = r.version := by
  have inc : p.incarnation = r.incarnation := by simp [joins] at joined; exact joined.1
  simp only [push, joined, rows] at sent
  split at sent
  · simp at sent
  · simp only [Bool.and_self, ite_true] at sent
    split at sent
    · simp at sent
    · simp only [Option.some.injEq] at sent
      subst sent
      simp [Device.land, same, inc, low, high]

/-- Rule 6: of a round that is news, a connection hears its version, unless it joins and holds nothing relevant. -/
theorem told {p : Option Pushed} {r : Round} (isNews : news p r.incarnation r.version = true) :
    (push relevant p r).1 = some (.hint r.incarnation r.version) ∨
    (∃ base c, (push relevant p r).1 = some (.rows r.incarnation base r.version c)) ∨
    (push relevant p r).1 = none ∧ (∃ q, p = some q ∧ joins q r = true) ∧ changes relevant r.incarnation r.base r.version = [] := by
  simp only [push, isNews]
  cases p with
  | none => simp
  | some q =>
    by_cases joined : (joins q r && r.rows) = true
    · simp only [joined, ite_true, Bool.not_true, Bool.false_eq_true, ite_false]
      split
      · rename_i empty
        simp at joined
        simp [empty, joined.1]
      · simp
    · simp [joined]

/-- Rule 6: a catch-up that is news names its version, in a hint unless the shared space answered. -/
theorem caught_up {p : Option Pushed} {cookie i v : Nat} {answered : Bool} (isNews : news p i v = true) :
    (catchUp p cookie i v answered).1 = some (.hint i v) ∨
    answered = true ∧ cookie = v ∧ (catchUp p cookie i v answered).1 = some (.rows i v v []) := by
  simp only [catchUp, isNews]
  by_cases same : (answered && p.isNone && cookie == v) = true
  · simp at same
    simp [same]
  · simp [same]

end Push
