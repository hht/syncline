import Thm.Schedule.Rules

/-! # A task that keeps resetting the object starts three times a day at most: rule 4 of when tasks run -/

namespace Schedule

variable {n : Nat}

/-- The clock after an event. -/
def Event.clock : Event → Nat → Nat
  | .begin_ now, _ => now
  | _, c => c

/-- The times a task started without finishing, last first, after an event: from none again once it finishes, is cancelled, or is put. -/
def Event.starts (n : Nat) (s : State) (starts : List Nat) : Event → List Nat
  | .begin_ now => if s.runs.isEmpty && (step s (.begin_ now)).runs.any (·.name == n) then now :: starts else starts
  | .at_ m _ => if m = n then [] else starts
  | .cancel m => if m = n then [] else starts
  | .settle m _ _ => if m = n ∧ s.runs.any (·.name == n) then [] else starts
  | .clear m => if m = n ∧ s.runs.any (·.name == n) then [] else starts
  | _ => starts

/-- States an object reaches by events in any order as the clock goes on, with the task's unfinished starts. -/
inductive Reached (n : Nat) : State → Nat → List Nat → Prop where
  | start : Reached n ⟨[], []⟩ 0 []
  | step {s : State} {clock : Nat} {starts : List Nat} (e : Event) : Reached n s clock starts → (∀ now, e = .begin_ now → clock ≤ now) →
      Reached n (step s e) (e.clock clock) (e.starts n s starts)

/-- The entry holds the starts back: as many are counted, or the count is full, or it waits a day from the last. -/
def Holds (starts : List Nat) (e : Entry) : Prop :=
  starts.length ≤ e.resets ∨ limit ≤ e.resets ∨
  e.leased = false ∧ 0 < e.failures ∧ limit - 1 ≤ e.resets ∧ ∀ x ∈ starts, x + pause ≤ e.due

structure Right (n : Nat) (s : State) (clock : Nat) (starts : List Nat) : Prop where
  one : (s.table.map (·.name)).Nodup
  past : ∀ x ∈ starts, x ≤ clock
  far : ∀ i a b, starts[i]? = some b → starts[i + 3]? = some a → a + pause ≤ b
  held : starts = [] ∨ ∃ e, get s.table n = some e ∧ Holds starts e

theorem Holds.asked {starts : List Nat} {e : Entry} (h : Holds starts e) (due : Nat) (release : Bool) : Holds starts (e.asked due release) := by
  unfold Entry.asked
  split
  · rename_i yes
    rcases h with h | h | h
    · exact .inl h
    · exact .inr (.inl h)
    · have := h.2.1
      simp [h.1] at yes
      omega
  · exact h

theorem Reached.right {s : State} {clock : Nat} {starts : List Nat} (h : Reached n s clock starts) : Right n s clock starts := by
  induction h with
  | start => exact ⟨by simp, by simp, by simp, .inl rfl⟩
  | @step s clock starts e _ forward ih =>
    have one := step_one ih.one e
    -- What leaves the starts as they were keeps all but the entry
    have same (h : e.starts n s starts = starts) (clock_ : clock ≤ e.clock clock)
        (held : ∀ x, get s.table n = some x → Holds starts x → ∃ y, get (Schedule.step s e).table n = some y ∧ Holds starts y) :
        Right n (Schedule.step s e) (e.clock clock) (e.starts n s starts) := by
      rw [h]
      refine ⟨one, fun x m => Nat.le_trans (ih.past x m) clock_, ih.far, ih.held.imp_right fun ⟨x, is, holds⟩ => held x is holds⟩
    have none_ (h : e.starts n s starts = []) : Right n (Schedule.step s e) (e.clock clock) (e.starts n s starts) := by
      rw [h]; exact ⟨one, by simp, by simp, .inl rfl⟩
    cases e with
    | by_ m due release =>
      refine same rfl (Nat.le_refl _) fun x is holds => ?_
      simp only [Schedule.step, get_by, is, Option.elim]
      split
      · exact ⟨_, rfl, holds.asked due release⟩
      · exact ⟨_, rfl, holds⟩
    | at_ m due =>
      by_cases mine : m = n
      · exact none_ (by simp [Event.starts, mine])
      · refine same (by simp [Event.starts, mine]) (Nat.le_refl _) fun x is holds => ⟨x, ?_, holds⟩
        have other : ¬ n = m := fun h => mine h.symm
        simp only [Schedule.step, get_put, other, ite_false, is]
    | cancel m =>
      by_cases mine : m = n
      · exact none_ (by simp [Event.starts, mine])
      · refine same (by simp [Event.starts, mine]) (Nat.le_refl _) fun x is holds => ⟨x, ?_, holds⟩
        have other : ¬ n = m := fun h => mine h.symm
        simp only [Schedule.step, get_cancel, other, ite_false, is]
    | reset => exact same rfl (Nat.le_refl _) fun x is holds => ⟨x, is, holds⟩
    | settle m now outcome =>
      by_cases mine : m = n ∧ s.runs.any (·.name == n)
      · exact none_ (by simp [Event.starts, mine])
      · refine same (by simp only [Event.starts, mine, ite_false]) (Nat.le_refl _) fun x is holds => ?_
        simp only [Schedule.step]
        split
        · rename_i r found
          have name : r.name = m := by simpa using List.find?_some found
          have other : ¬ n = m := fun h => mine ⟨h.symm, List.any_eq_true.2 ⟨r, List.mem_of_find?_eq_some found, by simp [name, h]⟩⟩
          cases outcome <;> simp only [Schedule.settle, get_by, get_put, name, other, ite_false, is] <;> exact ⟨x, rfl, holds⟩
        · exact ⟨x, is, holds⟩
    | clear m =>
      by_cases mine : m = n ∧ s.runs.any (·.name == n)
      · exact none_ (by simp [Event.starts, mine])
      · refine same (by simp only [Event.starts, mine, ite_false]) (Nat.le_refl _) fun x is holds => ⟨x, ?_, holds⟩
        simp only [Schedule.step]
        split
        · rename_i there
          have other : ¬ n = m := fun h => mine ⟨h.symm, h ▸ there⟩
          simp only [get_clear ih.one, other, ite_false, is]
        · exact is
    | begin_ now =>
      have forward := forward now rfl
      cases idle : s.runs.isEmpty with
      | false =>
        exact same (by simp [Event.starts, idle]) forward fun x is holds => ⟨x, by simp [Schedule.step, idle, is], holds⟩
      | true =>
        have after : Schedule.step s (.begin_ now) = ⟨(begin_ s.table now).1, (begin_ s.table now).2⟩ := by simp [Schedule.step, idle]
        cases found : get s.table n with
        | none =>
          have empty : starts = [] := ih.held.resolve_right fun ⟨x, is, _⟩ => by rw [found] at is; cases is
          have : (Event.begin_ now).starts n s starts = starts := by
            have : (begin_ s.table now).2.any (·.name == n) = false := by
              refine List.any_eq_false.2 fun r m => ?_
              obtain ⟨x, is, eq⟩ : ∃ x ∈ s.table, x.name = r.name := by
                unfold begin_ at m
                split at m
                · rename_i y some_
                  split at m
                  · cases m
                  · cases List.mem_singleton.1 m; exact ⟨y, (suspect_is some_).1, rfl⟩
                · obtain ⟨y, is, eq⟩ := List.mem_map.1 m
                  exact ⟨y, (List.mem_filter.1 is).1, by rw [← eq]⟩
              have := List.find?_eq_none.1 found x is
              rwa [eq] at this
            simp [Event.starts, after, this]
          exact same this forward fun x is => by rw [found] at is; cases is
        | some x =>
          rcases get_begin (now := now) ih.one found with ⟨due, few, is, run⟩ | ⟨_, full, is, none_⟩ | ⟨is, not⟩
          · have : (Event.begin_ now).starts n s starts = now :: starts := by
              have : (begin_ s.table now).2.any (·.name == n) = true := List.any_eq_true.2 ⟨_, run, by simp⟩
              simp [Event.starts, after, idle, this]
            rw [this]
            have holds : starts = [] ∨ Holds starts x := ih.held.imp_right fun ⟨y, is, holds⟩ => by rw [found] at is; cases is; exact holds
            refine ⟨one, fun y m => ?_, fun i a b first fourth => ?_, .inr ⟨x.start now, by rw [after]; exact is, ?_⟩⟩
            · rcases List.mem_cons.1 m with e | m
              · exact Nat.le_of_eq e
              · exact Nat.le_trans (ih.past y m) forward
            · cases i with
              | succ i => exact ih.far i a b (by simpa using first) (by simpa using fourth)
              | zero =>
                simp only [List.getElem?_cons_zero, Option.some.injEq] at first
                have there : starts[2]? = some a := by simpa using fourth
                have long := (List.getElem?_eq_some_iff.1 there).1
                rcases holds with h | h | h | h
                · simp [h] at there
                · simp only [limit] at few; omega
                · omega
                · have := h.2.2.2 a (List.mem_of_getElem? there)
                  omega
            · rcases holds with h | h | h | h
              · subst h; exact .inl (by simp [Entry.start])
              · exact .inl (by simp only [Entry.start, List.length_cons]; omega)
              · omega
              · exact .inr (.inl (by have := h.2.2.1; simp only [Entry.start]; omega))
          · refine same (by simp [Event.starts, after, none_]) forward fun y _ _ => ⟨x.rest now, by rw [after]; exact is, .inr (.inr ⟨rfl, ?_, ?_, ?_⟩)⟩
            · simp only [Entry.rest]; omega
            · exact Nat.le_refl _
            · intro z m
              have := ih.past z m
              simp only [Entry.rest]; omega
          · have : (begin_ s.table now).2.any (·.name == n) = false := List.any_eq_false.2 fun r m => by simpa using not r m
            exact same (by simp [Event.starts, after, this]) forward fun y is' holds => ⟨x, by rw [after]; exact is, by
              rw [found] at is'; cases is'; exact holds⟩

/-- Rule 4: of the starts of a task that finished none of them, each comes a day or more after the third before it, whatever else
happens, resets of the object and requests to run the task included. -/
theorem three_a_day {s : State} {clock : Nat} {starts : List Nat} (h : Reached n s clock starts) {i a b : Nat}
    (later : starts[i]? = some b) (third : starts[i + 3]? = some a) : a + pause ≤ b := h.right.far i a b later third

end Schedule
