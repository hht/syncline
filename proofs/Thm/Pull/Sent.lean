import Thm.Pull.Scan

/-! # What a chunk sent, from its operations alone -/

namespace Pull

variable {s : Space} {sub : List Nat} {cut : Cut}

/-- The row an operation sends. -/
def Op.row : Op → Option (Nat × Nat)
  | .drop _ _ => none
  | .put t k _ => some (t, k)
  | .del t k => some (t, k)

/-- Operations send a row, and do not drop its table after. -/
def Sent (ops : List Op) (t k : Nat) : Prop :=
  ∃ pre op post, ops = pre ++ op :: post ∧ op.row = some (t, k) ∧ ∀ r, Op.drop t r ∉ post

/-- No operation sends a row that those before it sent, but for its table dropped between. -/
def Once (ops : List Op) : Prop := ∀ pre op post t k, ops = pre ++ op :: post → op.row = some (t, k) → ¬ Sent pre t k

theorem snoc {ops pre post : List Op} {op x : Op} (h : ops ++ [op] = pre ++ x :: post) :
    (post = [] ∧ pre = ops ∧ x = op) ∨ ∃ post', post = post' ++ [op] ∧ ops = pre ++ x :: post' := by
  rcases List.eq_nil_or_concat post with e | ⟨post', y, e⟩
  · subst e
    obtain ⟨a, b⟩ := List.append_inj' h rfl
    simp at b
    exact .inl ⟨rfl, a.symm, b.symm⟩
  · subst e
    have h : ops ++ [op] = (pre ++ x :: post') ++ [y] := by simpa using h
    obtain ⟨a, b⟩ := List.append_inj' h rfl
    simp at b
    exact .inr ⟨post', by simp [b], a⟩

theorem Sent.snoc {ops : List Op} {op : Op} {t k : Nat} (h : Sent (ops ++ [op]) t k) :
    op.row = some (t, k) ∨ Sent ops t k ∧ ∀ r, op ≠ .drop t r := by
  obtain ⟨pre, x, post, eq, row, kept⟩ := h
  rcases Pull.snoc eq with ⟨_, _, e⟩ | ⟨post', e, eq'⟩
  · exact .inl (e ▸ row)
  · subst e
    exact .inr ⟨⟨pre, x, post', eq', row, fun r m => kept r (by simp [m])⟩, fun r e => kept r (by simp [e])⟩

theorem Once.snoc {ops : List Op} {op : Op} (h : Once ops) (new : ∀ t k, op.row = some (t, k) → ¬ Sent ops t k) : Once (ops ++ [op]) :=
  fun pre x post t k eq row => by
    rcases Pull.snoc eq with ⟨_, e, e'⟩ | ⟨post', _, eq⟩
    · subst e e'; exact new t k row
    · exact h pre x post' t k eq row

/-- A chunk's record of what it sent holds every row its operations say, and none was sent twice. -/
structure Chunk.Tracks (c : Chunk) : Prop where
  sent : ∀ t k, Sent c.ops t k → (t, k) ∈ c.sent
  once : Once c.ops

theorem Chunk.Tracks.drop {c : Chunk} (h : c.Tracks) (t : Nat) (r : Range) : (c.drop cut t r).Tracks := by
  refine ⟨fun t' k was => ?_, h.once.snoc fun _ _ e => by cases e⟩
  rcases was.snoc with e | ⟨was, other⟩
  · cases e
  · simp only [Chunk.drop, List.mem_filter, decide_eq_true_eq]
    exact ⟨h.sent t' k was, fun e => other r (by simp [e])⟩

theorem Chunk.Tracks.give {c : Chunk} (h : c.Tracks) (t k : Nat) : (c.give s sub cut t k).Tracks := by
  unfold Chunk.give
  split
  · exact h
  · rename_i new
    have row : (match s.shown sub t k with | some v => Op.put t k v | none => .del t k).row = some (t, k) := by split <;> rfl
    refine ⟨fun t' k' was => ?_, h.once.snoc fun t' k' e was => new ?_⟩
    · rcases was.snoc with e | ⟨was, _⟩
      · cases row.symm.trans e; simp
      · exact List.mem_cons_of_mem _ (h.sent t' k' was)
    · cases row.symm.trans e
      simpa using h.sent t k was

/-- What only an operation or the record of rows sent changes. -/
theorem Chunk.Tracks.same {c c' : Chunk} (h : c.Tracks) (ops : c'.ops = c.ops) (sent : c'.sent = c.sent) : c'.Tracks :=
  ⟨ops ▸ sent ▸ h.sent, ops ▸ h.once⟩

/-- The chunk a step leaves. -/
def Step.chunk : Step → Chunk
  | .on c => c
  | .stop c => c
  | .done c => c

theorem step_tracks {c : Chunk} (h : c.Tracks) : (step s sub cut c).chunk.Tracks := by
  unfold step
  split
  · rename_i t at_ _
    unfold scanStep
    split
    · exact h.same rfl rfl
    split
    · exact h.same rfl rfl
    rename_i g _
    have started : (if at_.isNone && g.drop then c.drop cut t g.range else c).Tracks := by
      split
      · exact h.drop t g.range
      · exact h
    simp only
    split
    · split
      · exact h
      · exact started.same rfl rfl
    · split
      · split
        · exact h
        · exact h.same rfl rfl
      · exact (started.give _ _).same rfl rfl
  · unfold tailStep
    split
    · simp only
      split
      · exact h.same rfl rfl
      · exact h
    split
    · exact h
    split
    · exact h.same rfl rfl
    split
    · exact h
    rename_i entry _ _ c' eq
    refine Chunk.Tracks.same (c := c') ?_ rfl rfl
    unfold entryStep at eq
    split at eq
    · split at eq
      · cases eq; exact h
      split at eq
      · cases eq
      · cases eq; exact h.drop _ _
    · split at eq
      · cases eq; exact h
      split at eq
      · cases eq
      · cases eq; exact h.give _ _

theorem steps_tracks : ∀ (fuel : Nat) {c : Chunk}, c.Tracks → (steps s sub cut fuel c).1.Tracks
  | 0, _, h => h
  | fuel + 1, c, h => by
    have := step_tracks (s := s) (sub := sub) (cut := cut) h
    unfold steps
    split
    · rename_i eq; rw [eq] at this; exact steps_tracks fuel this
    · rename_i eq; rw [eq] at this; exact this
    · rename_i eq; rw [eq] at this; exact this

end Pull
