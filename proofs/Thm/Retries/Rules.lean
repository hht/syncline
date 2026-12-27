import Spec.Retries

/-!
# The rules of a failing query, as theorems

1. Without changes a query runs and shows its error exactly as with TanStack Query alone, however long its runs take (`alone`).
2. However many changes come and whenever they do, a query that keeps failing shows its error no earlier than its retries take, the time
   of their runs included (`error_not_early`). When its runs take no time it shows it at that very time, as without changes: its next run
   always comes by then (`error_not_late`), and a run then shows it (`error_at_last`).
3. When its runs take no time, a query recovers no later than with TanStack Query alone: at every time TanStack Query alone would run it
   over the same changes, it runs too, or has shown its error (`follows`).
4. Once it showed rows or its error, or was run again by anything but a change, it has every retry again (`again_fresh`, `ended_fresh`).

`error_at_last` and rule 3 take every delay to be above 0. Not proven, for runs that take time: that the error shows once changes stop,
and that a query recovers no later than with TanStack Query alone, as a run can be under way when that would start one, which then waits
for the next. Time never goes back, and the app has focus: without it TanStack Query holds retries back, and a change starts them afresh.
-/

namespace Retries

/-- The time `n` retries take, their runs left out. -/
def spent (d : Nat → Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => spent d n + d n

theorem spent_mono (d : Nat → Nat) {m n : Nat} (h : m ≤ n) : spent d m ≤ spent d n := by
  induction h with
  | refl => exact Nat.le_refl _
  | step _ ih => exact Nat.le_trans ih (Nat.le_add_right _ _)

/-- Runs that failed since the first ended at `t₀`, each taking `takes` or longer and starting after the last ended: those of changes at
any time, those of retries at `next` or late. -/
inductive Slow (d : Nat → Nat) (takes t₀ : Nat) : Nat → Failing → Prop where
  | first : Slow d takes t₀ t₀ (fresh d 0 t₀)
  | run {before started now count : Nat} {r : Failing} : Slow d takes t₀ before r → before ≤ started → started + takes ≤ now →
      (0 < count → r.next ≤ started) → Slow d takes t₀ now (failed d r count started now)

theorem Slow.right {d : Nat → Nat} {takes t₀ now : Nat} {r : Failing} (h : Slow d takes t₀ now r) :
    t₀ + spent d r.used + r.used * takes ≤ now ∧ t₀ + spent d (r.used + 1) + r.used * takes ≤ r.due := by
  induction h with
  | first => simp [fresh, spent]
  | @run before started now count r _ after ended retry ih =>
    have := Nat.succ_mul r.used takes
    by_cases reached : r.due ≤ started ∨ (0 < count ∧ r.due ≤ r.next)
    · have : r.due ≤ started := by
        rcases reached with h | ⟨p, q⟩
        · exact h
        · exact Nat.le_trans q (retry p)
      simp [failed, tick, this]
      simp [spent] at *
      omega
    · simp only [not_or] at reached
      simp [failed, tick, reached.1, reached.2]
      omega

/-- Rule 2: the error shows no earlier than the retries and their runs take. -/
theorem error_not_early {d : Nat → Nat} {takes t₀ now limit : Nat} {r : Failing} (h : Slow d takes t₀ now r)
    (e : shown limit r = .error) : t₀ + spent d limit + limit * takes ≤ now := by
  have : limit ≤ r.used := by
    simp only [shown] at e
    split at e <;> simp_all
  have := spent_mono d this
  have := Nat.mul_le_mul_right takes ‹limit ≤ r.used›
  have := h.right.1
  omega

/-- A failing query first run at `t₀` whose error clock is right: `now` it used the retries that took until now, the next due after the
time they take. -/
structure Right (d : Nat → Nat) (t₀ now : Nat) (r : Failing) : Prop where
  used : t₀ + spent d r.used ≤ now
  due : r.due = t₀ + spent d (r.used + 1)

theorem fresh_right (d : Nat → Nat) (t₀ : Nat) : Right d t₀ t₀ (fresh d 0 t₀) :=
  ⟨by simp [fresh, spent], by simp [fresh, spent]⟩

/-- A run no later than the error clock is due, of a change, or once it is, of a retry, keeps it right. -/
theorem failed_right {d : Nat → Nat} {t₀ before now count : Nat} {r : Failing} (h : Right d t₀ before r) (after : before ≤ now)
    (hle : now ≤ r.due) (retry : 0 < count → now = r.next) : Right d t₀ now (failed d r count now now) := by
  have hdue := h.due
  have hused := h.used
  by_cases reached : r.due ≤ now
  · have : now = r.due := Nat.le_antisymm hle reached
    constructor <;> simp [failed, tick, reached] <;> simp [spent] at * <;> omega
  · have unreached : ¬ (0 < count ∧ r.due ≤ r.next) := fun ⟨p, q⟩ => reached (retry p ▸ q)
    constructor <;> simp [failed, tick, reached, unreached] <;> omega

/-- Runs that failed since the first at `t₀`, taking no time, with the times of the `changes` among them, latest first: changes no later
than the next retry, which else had run, and retries on time. -/
inductive Failed (d : Nat → Nat) (t₀ : Nat) : (changes : List Nat) → (now : Nat) → Failing → Prop where
  | first : Failed d t₀ [] t₀ (fresh d 0 t₀)
  | run {changes : List Nat} {before now count : Nat} {r : Failing} : Failed d t₀ changes before r → before ≤ now → now ≤ r.next →
      (0 < count → now = r.next) → Failed d t₀ (if count = 0 then now :: changes else changes) now (failed d r count now now)

/-- When runs take no time, none misses a retry, so the query runs again once the first clock is due. -/
theorem Failed.next_eq {d : Nat → Nat} {t₀ now : Nat} {changes : List Nat} {r : Failing} (h : Failed d t₀ changes now r) :
    r.next = min r.ownDue r.due := by
  cases h with
  | first => simp [fresh]
  | @run _ _ _ count r _ _ due retry =>
    by_cases reached : r.due ≤ now
    · simp [failed, tick, reached]
    · have unreached : ¬ (0 < count ∧ r.due ≤ r.next) := fun ⟨p, q⟩ => reached (retry p ▸ q)
      simp [failed, tick, reached, unreached]

theorem Failed.right {d : Nat → Nat} {t₀ now : Nat} {changes : List Nat} {r : Failing} (h : Failed d t₀ changes now r) :
    Right d t₀ now r := by
  induction h with
  | first => exact fresh_right d t₀
  | run ran after due retry ih => exact failed_right ih after (Nat.le_trans due (ran.next_eq ▸ Nat.min_le_right _ _)) retry

/-- Rule 2: while the error does not show, the query runs again by the time the retries take. -/
theorem error_not_late {d : Nat → Nat} {t₀ now limit : Nat} {changes : List Nat} {r : Failing} (h : Failed d t₀ changes now r)
    (e : shown limit r ≠ .error) :
    r.next ≤ t₀ + spent d limit := by
  have : r.used + 1 ≤ limit := by
    simp only [shown] at e
    split at e <;> simp_all
    omega
  exact Nat.le_trans (h.next_eq ▸ Nat.min_le_right _ _) (h.right.due ▸ Nat.add_le_add_left (spent_mono d this) t₀)

/-- With delays above 0, the next retry is due after the run that failed. -/
theorem Failed.ahead {d : Nat → Nat} {t₀ now : Nat} {changes : List Nat} {r : Failing} (h : Failed d t₀ changes now r)
    (positive : ∀ n, 0 < d n) : now < r.due := by
  cases h with
  | first => simp [fresh, positive]
  | @run _ _ _ count r _ _ due retry =>
    have := positive (r.used + 1)
    by_cases reached : r.due ≤ now
    · simp [failed, tick, reached, this]
    · have unreached : ¬ (0 < count ∧ r.due ≤ r.next) := fun ⟨p, q⟩ => reached (retry p ▸ q)
      simp [failed, tick, reached, unreached]
      omega

/-- With delays above 0, so is TanStack Query's own. -/
theorem Failed.own_ahead {d : Nat → Nat} {t₀ now : Nat} {changes : List Nat} {r : Failing} (h : Failed d t₀ changes now r)
    (positive : ∀ n, 0 < d n) : now < r.ownDue := by
  cases h with
  | first => simp [fresh, positive]
  | @run _ _ _ count r _ _ due retry =>
    by_cases zero : count = 0
    · simp [failed, zero, positive]
    · have := positive (r.own + 1)
      by_cases reached : r.ownDue ≤ now
      · simp [failed, tick, zero, reached, this]
      · have unreached : ¬ (0 < count ∧ r.ownDue ≤ r.next) := fun ⟨p, q⟩ => reached (retry p ▸ q)
        simp [failed, tick, zero, reached, unreached]
        omega

/-- Rule 2: with delays above 0, a run failing at the time the retries take shows the error. -/
theorem error_at_last {d : Nat → Nat} {t₀ limit : Nat} {changes : List Nat} {r : Failing}
    (h : Failed d t₀ changes (t₀ + spent d limit) r) (positive : ∀ n, 0 < d n) : shown limit r = .error := by
  simp only [shown]
  split
  · rfl
  · have := h.ahead positive
    have := h.right.due
    have := spent_mono d (show r.used + 1 ≤ limit by omega)
    omega

/-- Rule 1: with retries alone the two clocks are one, TanStack Query's own. -/
theorem alone (d : Nat → Nat) (count before started now : Nat) (due : (fresh d count before).next ≤ started) (ended : started ≤ now) :
    failed d (fresh d count before) (count + 1) started now = fresh d (count + 1) now := by
  have : before + d count ≤ now := Nat.le_trans due ended
  simp [fresh, failed, tick, this]

/-- TanStack Query alone: `n` retries into its fetch, the next due at `due`, all runs since the first at `t₀` having failed, which take
no time. Each of the `changes`, latest first, starts its count over; `now` is the last run. -/
inductive Alone (d : Nat → Nat) (t₀ : Nat) : (changes : List Nat) → (now n due : Nat) → Prop where
  | first : Alone d t₀ [] t₀ 0 (t₀ + d 0)
  | retry {changes : List Nat} {now n due : Nat} : Alone d t₀ changes now n due → Alone d t₀ changes due (n + 1) (due + d (n + 1))
  | change {changes : List Nat} {now n due at_ : Nat} : Alone d t₀ changes now n due → now ≤ at_ → at_ ≤ due →
      Alone d t₀ (at_ :: changes) at_ 0 (at_ + d 0)

/-- A query runs whenever its error clock is due until the time TanStack Query alone would run it, or a change comes, at `at_`. -/
theorem runs_until {d : Nat → Nat} (positive : ∀ n, 0 < d n) {t₀ at_ : Nat} {changes : List Nat} (k : Nat) {now : Nat} {r : Failing}
    (h : Failed d t₀ changes now r) (before : now ≤ at_) (until_ : at_ ≤ r.ownDue) (left : at_ - r.due ≤ k) :
    ∃ now' r', Failed d t₀ changes now' r' ∧ now' ≤ at_ ∧ at_ ≤ r'.due ∧ r'.own = r.own ∧ r'.ownDue = r.ownDue := by
  induction k generalizing now r with
  | zero => exact ⟨now, r, h, before, by omega, rfl, rfl⟩
  | succ k ih =>
    by_cases due : at_ ≤ r.due
    · exact ⟨now, r, h, before, due, rfl, rfl⟩
    · have next : r.next = r.due := by have := h.next_eq; omega
      have ahead := h.ahead positive
      have ran : Failed d t₀ changes r.due (failed d r 1 r.due r.due) := .run (count := 1) h (by omega) (by omega) (fun _ => next.symm)
      have own : (failed d r 1 r.due r.due).own = r.own ∧ (failed d r 1 r.due r.due).ownDue = r.ownDue := by
        have p : ¬ r.ownDue ≤ r.due := by omega
        simp [failed, tick, next, p]
      have more : r.due + d (r.used + 1) = (failed d r 1 r.due r.due).due := by simp [failed, tick]
      have := positive (r.used + 1)
      obtain ⟨now', r', a, b, c, e, f⟩ := ih ran (by omega) (by omega) (by omega)
      exact ⟨now', r', a, b, c, e.trans own.1, f.trans own.2⟩

/-- Rule 3: at every time TanStack Query alone runs a failing query over some changes, this one, unless its error showed, runs too over
the same changes, and TanStack Query's clock stands the same in both. -/
theorem follows {d : Nat → Nat} (positive : ∀ n, 0 < d n) {t₀ now n due : Nat} {changes : List Nat}
    (h : Alone d t₀ changes now n due) : ∃ r, Failed d t₀ changes now r ∧ r.own = n ∧ r.ownDue = due := by
  induction h with
  | first => exact ⟨_, .first, rfl, rfl⟩
  | @retry _ now n due _ ih =>
    obtain ⟨r, ran, own, ownDue⟩ := ih
    have ahead := ran.own_ahead positive
    obtain ⟨now', r', ran', before, after, own', ownDue'⟩ := runs_until positive (due - r.due) ran (by omega) (by omega) (Nat.le_refl _)
    have next : due = r'.next := by have := ran'.next_eq; omega
    refine ⟨_, .run (count := 1) ran' before (by omega) (fun _ => next), ?_⟩
    have : r'.ownDue ≤ due := by omega
    simp [failed, tick, this, own', own]
  | @change _ now n due at_ _ later earlier ih =>
    obtain ⟨r, ran, own, ownDue⟩ := ih
    obtain ⟨now', r', ran', before, after, own', ownDue'⟩ := runs_until positive (at_ - r.due) ran later (by omega) (Nat.le_refl _)
    refine ⟨_, .run (count := 0) ran' before ?_ (fun p => absurd p (Nat.lt_irrefl _)), ?_⟩
    · have := ran'.next_eq; omega
    · simp [failed]

/-- Rule 4: anything but a change or a retry starts afresh. -/
theorem again_fresh (d : Nat → Nat) (limit now : Nat) (s : State) :
    step d limit s .again now true = shown limit (fresh d 0 now) := by
  cases s <;> rfl

/-- Rule 4: a query that showed rows or its error starts afresh, a change running it included. -/
theorem ended_fresh (d : Nat → Nat) (limit now : Nat) (event : Event) :
    step d limit .rows event now true = shown limit (fresh d 0 now) ∧
    step d limit .error event now true = shown limit (fresh d 0 now) := by
  cases event <;> exact ⟨rfl, rfl⟩

end Retries
