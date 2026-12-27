import Spec.Pull

/-! # What a scan passes: lemmas for the rules of a pull -/

namespace Pull

variable {s : Space} {sub : List Nat} {t k : Nat}

/-- The buckets a row is in. -/
def Space.own (s : Space) (t k : Nat) : List Nat := match s.rows t k with | some (_, own) => own | none => []

/-- Two devices are shown the same of a row when it is in a bucket of the one just if it is in one of the other. -/
theorem shown_congr {bs bs' : List Nat} (h : s.synced t = true → ((∃ b ∈ s.own t k, b ∈ bs) ↔ ∃ b ∈ s.own t k, b ∈ bs')) :
    s.shown bs t k = s.shown bs' t k := by
  unfold Space.shown
  by_cases synced : s.synced t = true
  · have h := h synced
    unfold Space.own at h
    simp only [synced, ite_true]
    split
    · rename_i v own row
      simp only [row] at h
      have : own.any (bs.contains ·) = own.any (bs'.contains ·) := by
        rw [Bool.eq_iff_iff]
        simpa [List.any_eq_true] using h
      rw [this]
    · rfl
  · simp [synced]

theorem shown_none {bs : List Nat} (h : ∀ b ∈ s.own t k, b ∉ bs) : s.shown bs t k = none := by
  have : s.shown bs t k = s.shown [] t k := shown_congr fun _ => by
    constructor
    · rintro ⟨b, a, c⟩; exact absurd c (h b a)
    · rintro ⟨b, _, c⟩; cases c
  rw [this]
  unfold Space.shown
  split
  · split
    · simp
    · rfl
  · rfl

/-- The lane of bucket `b` at a key passed once the scan stands at key `k₀` of bucket `b₀`. -/
def PassedAt (b₀ k₀ b k : Nat) : Prop := b < b₀ ∨ b = b₀ ∧ k < k₀

/-- The buckets whose rows at a key the device holds, the scan standing at key `k₀` of bucket `b₀`. -/
def passed (g : Region) (b₀ k₀ k : Nat) : List Nat := g.held ++ g.lanes.filter fun b => decide (b < b₀) || (b == b₀ && decide (k < k₀))

theorem mem_passed {g : Region} {b₀ k₀ b : Nat} : b ∈ passed g b₀ k₀ k ↔ b ∈ g.held ∨ b ∈ g.lanes ∧ PassedAt b₀ k₀ b k := by
  simp [passed, PassedAt]

theorem hit_none {g : Region} {b : Nat} (h : hit s g t b k = none) (range : g.range.holds k = true) : b ∉ s.own t k := by
  unfold hit at h
  unfold Space.own
  split at h
  · rename_i v own row
    simp [range] at h
    simp [row, h]
  · rename_i row
    simp [row]

theorem hit_some {g : Region} {b : Nat} (h : (hit s g t b k).isSome = true) : b ∈ s.own t k ∧ g.range.holds k = true := by
  unfold hit at h
  unfold Space.own
  split at h
  · rename_i v own row
    split at h
    · rename_i both
      simp at both
      simp [row, both]
    · simp at h
  · simp at h

theorem nextKey_none {g : Region} {b k₀ : Nat} (bounded : ∀ k, s.size ≤ k → s.rows t k = none) (h : nextKey s g t b k₀ = none)
    (from_ : k₀ ≤ k) : hit s g t b k = none := by
  by_cases inside : k < s.size
  · have := List.find?_eq_none.1 h k (List.mem_range.2 inside)
    simpa [from_] using this
  · simp [hit, bounded k (Nat.le_of_not_lt inside)]

theorem nextKey_some {g : Region} {b k₀ k' : Nat} (h : nextKey s g t b k₀ = some k') :
    k₀ ≤ k' ∧ k' < s.size ∧ (hit s g t b k').isSome = true ∧ ∀ k, k₀ ≤ k → k < k' → hit s g t b k = none := by
  unfold nextKey at h
  have found := List.find?_some h
  have mem := List.mem_of_find?_eq_some h
  simp only [Bool.and_eq_true, decide_eq_true_eq] at found
  refine ⟨found.1, List.mem_range.1 mem, found.2, fun k low high => ?_⟩
  obtain ⟨_, as, bs, split_, before⟩ := List.find?_eq_some_iff_append.1 h
  have sorted : (List.range s.size).Pairwise (· < ·) := List.pairwise_lt_range
  have inside : k ∈ List.range s.size := List.mem_range.2 (Nat.lt_trans high (List.mem_range.1 mem))
  rw [split_] at sorted inside
  have : k ∈ as := by
    rcases List.mem_append.1 inside with h | h
    · exact h
    · rcases List.mem_cons.1 h with h | h
      · omega
      · have := (List.pairwise_cons.1 (List.pairwise_append.1 sorted).2.1).1 k h
        omega
  have := before k this
  simpa [low] using this

theorem nextRow_none {g : Region} {b₀ k₀ : Nat} (bounded : ∀ k, s.size ≤ k → s.rows t k = none) :
    ∀ {lanes : List Nat}, nextRow s g t b₀ k₀ lanes = none → ∀ b ∈ lanes, ¬ PassedAt b₀ k₀ b k → hit s g t b k = none
  | [], _, _, mem, _ => by cases mem
  | lane :: lanes, h, b, mem, new => by
    unfold nextRow at h
    split at h
    · rename_i low
      rcases List.mem_cons.1 mem with e | mem
      · exact absurd (Or.inl (e ▸ low)) new
      · exact nextRow_none bounded h b mem new
    · split at h
      · cases h
      · rename_i none_
        rcases List.mem_cons.1 mem with e | mem
        · subst e
          refine nextKey_none bounded none_ ?_
          simp only [PassedAt] at new
          split <;> omega
        · exact nextRow_none bounded h b mem new

theorem nextRow_some {g : Region} {b₀ k₀ b' k' : Nat} (bounded : ∀ k, s.size ≤ k → s.rows t k = none) :
    ∀ {lanes : List Nat}, lanes.Pairwise (· < ·) → nextRow s g t b₀ k₀ lanes = some (b', k') →
      b' ∈ lanes ∧ k' < s.size ∧ ¬ PassedAt b₀ k₀ b' k' ∧ (hit s g t b' k').isSome = true ∧
      ∀ b ∈ lanes, ∀ k, ¬ PassedAt b₀ k₀ b k → PassedAt b' k' b k → hit s g t b k = none
  | [], _, h => by cases h
  | lane :: lanes, sorted, h => by
    have ⟨least, rest⟩ := List.pairwise_cons.1 sorted
    unfold nextRow at h
    split at h
    · rename_i low
      obtain ⟨mem, size, new, found, between⟩ := nextRow_some bounded rest h
      refine ⟨List.mem_cons_of_mem _ mem, size, new, found, fun b m k n p => ?_⟩
      rcases List.mem_cons.1 m with e | m
      · exact absurd (Or.inl (e ▸ low)) n
      · exact between b m k n p
    · rename_i high
      split at h
      · rename_i k'' some_
        cases h
        obtain ⟨from_, size, found, before⟩ := nextKey_some some_
        refine ⟨List.mem_cons_self, size, ?_, found, fun b m k n p => ?_⟩
        · simp only [PassedAt]
          split at from_ <;> omega
        · rcases List.mem_cons.1 m with e | m
          · subst e
            simp only [PassedAt] at n p
            refine before k ?_ (by omega)
            split <;> omega
          · have := least b m
            simp only [PassedAt] at p
            omega
      · rename_i none_
        obtain ⟨mem, size, new, found, between⟩ := nextRow_some bounded rest h
        refine ⟨List.mem_cons_of_mem _ mem, size, new, found, fun b m k n p => ?_⟩
        rcases List.mem_cons.1 m with e | m
        · subst e
          refine nextKey_none bounded none_ ?_
          simp only [PassedAt] at n
          split <;> omega
        · exact between b m k n p

end Pull
