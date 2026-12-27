import Thm.Rebase.Rules

/-! # What a write is and does: rule 5 of a device's own writes -/

namespace Rebase

variable {S : Schema}

/-- A row that goes with those deleted: one of them, or one that refers to a row that goes. -/
inductive Falls (S : Schema) (db : Db) (deleted : List Key) : Key → Prop where
  | named {k : Key} : k ∈ deleted → Falls S db deleted k
  | refers {k p : Key} : k ∈ S.keys → p ∈ refersTo S db k → Falls S db deleted p → Falls S db deleted k

theorem gone_falls {db : Db} {deleted : List Key} : ∀ {n : Nat} {keys : List Key}, (∀ k ∈ keys, Falls S db deleted k) →
    ∀ k ∈ gone S db n keys, Falls S db deleted k
  | 0, _, h => h
  | n + 1, keys, h => by
    unfold gone
    simp only
    split
    · exact h
    · refine gone_falls fun k m => ?_
      rcases List.mem_append.1 m with m | m
      · exact h k m
      · have ⟨is, new⟩ := List.mem_filter.1 m
        simp only [Bool.and_eq_true, List.any_eq_true, List.contains_eq_mem, decide_eq_true_eq] at new
        obtain ⟨p, refers, there⟩ := new.2
        exact .refers is refers (h p there)

theorem gone_keeps {db : Db} : ∀ {n : Nat} {keys : List Key}, ∀ k ∈ keys, k ∈ gone S db n keys
  | 0, _, _, m => m
  | n + 1, keys, k, m => by
    unfold gone
    simp only
    split
    · exact m
    · exact gone_keeps k (List.mem_append_left _ m)

theorem fewer_left {l : List Key} {keys more : List Key} {k : Key} (is : k ∈ l) (new : k ∉ keys) (added : k ∈ more) :
    (l.filter fun x => !(keys ++ more).contains x).length < (l.filter fun x => !keys.contains x).length := by
  have : (l.filter fun x => !(keys ++ more).contains x) = (l.filter fun x => !keys.contains x).filter fun x => !more.contains x := by
    rw [List.filter_filter]
    congr 1
    funext x
    by_cases a : x ∈ keys <;> by_cases b : x ∈ more <;> simp [a, b]
  rw [this]
  exact List.length_filter_lt_length_iff_exists.2 ⟨k, List.mem_filter.2 ⟨is, by simpa using new⟩, by simpa using added⟩

/-- The rows gone are all: none left refers to one of them. -/
theorem gone_all {db : Db} : ∀ {n : Nat} {keys : List Key}, (S.keys.filter fun x => !keys.contains x).length ≤ n →
    ∀ k ∈ S.keys, ∀ p ∈ refersTo S db k, p ∈ gone S db n keys → k ∈ gone S db n keys
  | 0, keys, left, k, is, _, _, _ => by
    have := List.eq_nil_of_length_eq_zero (Nat.le_zero.1 left)
    have := List.filter_eq_nil_iff.1 this k is
    simpa [gone] using this
  | n + 1, keys, left, k, is, p, refers, there => by
    unfold gone at there ⊢
    simp only at there ⊢
    split at there
    · rename_i none_
      simp only [none_, ite_true]
      have := List.filter_eq_nil_iff.1 (List.isEmpty_iff.1 none_) k is
      simp only [Bool.and_eq_true, Bool.not_eq_true', not_and, List.any_eq_true, not_exists, List.contains_eq_mem,
        decide_eq_false_iff_not, decide_eq_true_eq] at this
      exact Classical.byContradiction fun out => this out p refers there
    · rename_i some_
      simp only [some_, Bool.false_eq_true, ite_false]
      refine gone_all ?_ k is p refers there
      obtain ⟨x, m⟩ := List.exists_mem_of_ne_nil _ fun e => some_ (List.isEmpty_iff.2 e)
      have ⟨is, new⟩ := List.mem_filter.1 m
      simp only [Bool.and_eq_true, Bool.not_eq_true', List.contains_eq_mem, decide_eq_false_iff_not] at new
      have := fewer_left is new.1 m
      omega

/-- Rule 5: a write deletes the rows it names that are there, and those that refer to them, and so on; all others are as it made them. -/
theorem deletes {db after : Db} {cs : List Change} (h : write S db cs = some after) (k : Key) :
    (Falls S (made S db cs) (cs.filterMap (·.deletes (made S db cs))) k → after k = none) ∧
    (¬ Falls S (made S db cs) (cs.filterMap (·.deletes (made S db cs))) k → after k = made S db cs k) := by
  unfold write at h
  simp only at h
  split at h
  · cases h
    generalize cs.filterMap (·.deletes (made S db cs)) = deleted
    constructor
    · intro falls
      have : k ∈ gone S (made S db cs) S.keys.length deleted := by
        induction falls with
        | named m => exact gone_keeps _ m
        | refers is refers _ ih => exact gone_all (List.length_filter_le _ _) _ is _ refers ih
      simp [this]
    · intro stays
      have : k ∉ gone S (made S db cs) S.keys.length deleted := fun m => stays (gone_falls (fun _ => .named) k m)
      simp [this]
  · cases h

/-- Rule 5: a row a write made or changed refers only to rows that are there after it. -/
theorem refers {db after : Db} {cs : List Change} (h : write S db cs = some after) {c : Change} (is : c ∈ cs)
    (makes : ∀ k, c ≠ .del k) : ∀ p ∈ refersTo S after c.key, (after p).isSome := by
  unfold write at h
  simp only at h
  split at h
  · rename_i stands
    cases h
    have := List.all_eq_true.1 stands c is
    cases c with
    | del k => exact absurd rfl (makes k)
    | put k values => exact List.all_eq_true.1 this
    | patch k values => exact List.all_eq_true.1 this
  · cases h

/-- Rows have the columns of their table. -/
def Wide (S : Schema) (db : Db) : Prop := ∀ k row, db k = some row → row.length = S.width k.1

/-- What a value listed for a column is found as. -/
theorem listed (keep : Nat × Nat → Bool) : ∀ (row : Row) (from_ i : Nat) (h : i < row.length),
    (((row.zipIdx from_).filter keep).map fun (v, column) => (column, v)).find? (·.1 == from_ + i) =
    if keep (row[i], from_ + i) then some (from_ + i, row[i]) else none
  | v :: row, from_, i, h => by
    have later : ∀ x ∈ ((row.zipIdx (from_ + 1)).filter keep).map fun (v, column) => (column, v), x.1 ≠ from_ := fun x m e => by
      obtain ⟨⟨v, column⟩, m, eq⟩ := List.mem_map.1 m
      have := List.le_snd_of_mem_zipIdx (List.mem_filter.1 m).1
      subst eq
      simp only at e this
      omega
    cases i with
    | zero =>
      have none_ : (((row.zipIdx (from_ + 1)).filter keep).map fun (v, column) => (column, v)).find? (·.1 == from_) = none :=
        List.find?_eq_none.2 fun x m => by simpa using later x m
      simp only [List.zipIdx_cons, List.filter_cons, Nat.add_zero, List.getElem_cons_zero]
      split
      · simp
      · exact none_
    | succ i =>
      have := listed keep row (from_ + 1) i (by simpa using h)
      simp only [List.zipIdx_cons, List.filter_cons, List.getElem_cons_succ]
      rw [show from_ + (i + 1) = from_ + 1 + i by omega]
      split
      · simp only [List.map_cons, List.find?_cons, show (from_ == from_ + 1 + i) = false by simp; omega]
        exact this
      · exact this

theorem given_differing {before after : Row} (same : before.length = after.length) : given before (differing before after) = after := by
  refine List.ext_getElem (by simp [given, same]) fun i h h' => ?_
  have := listed (fun (v, column) => decide (before.getD column 0 ≠ v)) after 0 i h'
  simp only [Nat.zero_add] at this
  simp only [given, List.getElem_mapIdx, differing]
  rw [this]
  have inside : i < before.length := by omega
  by_cases e : before[i] = after[i] <;> simp [e, List.getD_eq_getElem?_getD, inside]

theorem given_all {fresh row : Row} (same : fresh.length = row.length) : given fresh (row.zipIdx.map fun (v, column) => (column, v)) = row := by
  refine List.ext_getElem (by simp [given, same]) fun i h h' => ?_
  have := listed (fun _ => true) row 0 i h'
  rw [List.filter_eq_self.2 fun _ _ => rfl] at this
  simp only [Nat.zero_add, ite_true] at this
  simp only [given, List.getElem_mapIdx]
  rw [this]
  rfl

theorem upsert_at {db db' : Db} {k : Key} (h : db k = db' k) (c : Change) : upsert S db c k = upsert S db' c k := by
  unfold upsert
  split
  · exact h
  · cases c <;> simp only [h]

/-- One change at most for each row, each is done where the row was as at first. -/
theorem made_at (f : Key → Option Change) (named : ∀ k c, f k = some c → c.key = k) : ∀ {l : List Key} (db : Db) (k : Key), l.Nodup → k ∈ l →
    (l.filterMap f).foldl (upsert S) db k = (f k).elim (db k) fun c => upsert S db c k
  | x :: l, db, k, once, is => by
    have ⟨new, once⟩ := List.nodup_cons.1 once
    have others : ∀ (db : Db), k ∉ l → (l.filterMap f).foldl (upsert S) db k = db k := fun db out => upserts_other fun c m e => by
      obtain ⟨y, m, eq⟩ := List.mem_filterMap.1 m
      exact out (by rw [← e, named y c eq]; exact m)
    rcases List.mem_cons.1 is with e | is
    · subst e
      cases found : f k with
      | none => simp only [List.filterMap_cons, found, others db new, Option.elim]
      | some c => simp only [List.filterMap_cons, found, List.foldl_cons, others _ new, Option.elim]
    · have ne : x ≠ k := fun e => new (e ▸ is)
      cases found : f x with
      | none => simp only [List.filterMap_cons, found]; exact made_at f named db k once is
      | some c =>
        have same : upsert S db c k = db k := by
          have : ¬ k = c.key := fun e => ne (by rw [e, named x c found])
          simp [upsert, this]
        simp only [List.filterMap_cons, found, List.foldl_cons]
        rw [made_at f named _ k once is]
        cases f k with
        | none => exact same
        | some c' => exact upsert_at same c'

/-- Rule 5: a write makes and changes rows to just what the app's statements left, and names for deletion just those they deleted. -/
theorem recorded {before body : Db} (once : S.keys.Nodup) (wide : Wide S before) (wide' : Wide S body) {k : Key} (is : k ∈ S.keys) :
    ((body k).isSome → made S before (changes S before body) k = body k) ∧
    (.del k ∈ changes S before body ↔ (before k).isSome ∧ body k = none) := by
  constructor
  · intro there
    unfold made changes
    rw [made_at _ ?_ before k once is]
    · obtain ⟨row, after⟩ := Option.isSome_iff_exists.1 there
      have long := wide' k row after
      cases first : before k with
      | none =>
        simp only [after, Option.elim, upsert, Change.key, ne_eq, not_true_eq_false, ite_false, first, Option.getD_none]
        rw [given_all (by simp [long])]
      | some old =>
        have long' := wide k old first
        simp only [after]
        split
        · rename_i e; simp only [Option.elim, e]
        · simp only [Option.elim, upsert, Change.key, ne_eq, not_true_eq_false, ite_false, first, Option.map_some]
          rw [given_differing (by omega)]
    · intro x c h
      split at h
      · cases h; rfl
      · cases h; rfl
      · split at h <;> cases h; rfl
      · cases h
  · simp only [changes, List.mem_filterMap]
    constructor
    · rintro ⟨x, _, h⟩
      split at h
      · cases h
      · rename_i a b; cases h; exact ⟨by simp [a], b⟩
      · split at h <;> cases h
      · cases h
    · rintro ⟨there, gone_⟩
      obtain ⟨row, h⟩ := Option.isSome_iff_exists.1 there
      exact ⟨k, is, by simp [h, gone_]⟩

end Rebase
