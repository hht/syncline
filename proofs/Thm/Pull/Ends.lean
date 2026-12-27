import Thm.Pull.Scan

/-! # What is left of a pull, less after each step -/

namespace Pull

variable {s : Space} {sub : List Nat} {cut : Cut}

/-- Steps at most to scan one table. -/
def width (s : Space) (sub : List Nat) : Nat := (sub.sum + 1) * (s.size + 1)

def leftInTable (s : Space) (sub : List Nat) : Option (Nat × Nat) → Nat
  | none => width s sub
  | some (b, k) => (sub.sum - b) * (s.size + 1) + (s.size - k)

def leftToScan (s : Space) (sub : List Nat) : Option (Nat × Option (Nat × Nat)) → Nat
  | none => 0
  | some (t, at_) => 1 + (s.tables - t) * (width s sub + 1) + leftInTable s sub at_

def leftInLog (skip : Nat) : List (List Entry) → Nat
  | [] => 0
  | commit :: rest => 1 + (commit.length - skip) + leftInLog 0 rest

/-- Steps at most until a pull ends, if nothing is written meanwhile: of another round if tables may have entered since this one began, of
the scan, and of the log. -/
def left (s : Space) (sub : List Nat) (p : Position) : Nat :=
  (if p.round.to < s.log.length then leftToScan s sub (some (0, none)) + 1 else 0) + leftToScan s sub p.scan + leftInLog p.skip (s.log.drop p.at_)

theorem le_sum : ∀ {l : List Nat} {b : Nat}, b ∈ l → b ≤ l.sum
  | x :: l, b, m => by
    rcases List.mem_cons.1 m with e | m
    · simp [e]
    · have := le_sum m
      simp only [List.sum_cons]; omega

/-- The buckets a position counts as added are subscribed to. -/
def Position.Subscribed (sub : List Nat) (p : Position) : Prop := ∀ b ∈ p.round.added, b ∈ sub

theorem lanes_in {r : Round} {t : Nat} {g : Region} (added : ∀ b ∈ r.added, b ∈ sub) (h : region s sub r t = some g) : ∀ b ∈ g.lanes, b ∈ sub := by
  intro b m
  unfold region at h
  split at h
  · cases h; exact (List.mem_filter.1 m).1
  split at h
  · split at h
    · cases h; exact (List.mem_filter.1 m).1
    · cases h; cases m
  · simp only at h
    split at h
    · cases h; exact added b (List.mem_filter.1 m).1
    · cases h

/-- The row a scan goes to next is further, in a lane of the region. -/
theorem nextRow_further {g : Region} {t b k b' k' : Nat} :
    ∀ {lanes : List Nat}, nextRow s g t b k lanes = some (b', k') → b' ∈ lanes ∧ k' < s.size ∧ (b < b' ∨ b = b' ∧ k ≤ k')
  | [], h => by cases h
  | lane :: lanes, h => by
    unfold nextRow at h
    split at h
    · obtain ⟨m, rest⟩ := nextRow_further h
      exact ⟨List.mem_cons_of_mem _ m, rest⟩
    · split at h
      · rename_i some_
        cases h
        obtain ⟨from_, size, _⟩ := nextKey_some some_
        refine ⟨List.mem_cons_self, size, ?_⟩
        split at from_ <;> omega
      · obtain ⟨m, rest⟩ := nextRow_further h
        exact ⟨List.mem_cons_of_mem _ m, rest⟩

theorem further_lane {w b b' x y sum : Nat} (low : b < b') (high : b' ≤ sum) (y_ : y < w) : (sum - b') * w + y < (sum - b) * w + x := by
  have : (sum - b' + 1) * w ≤ (sum - b) * w := Nat.mul_le_mul_right w (by omega)
  rw [Nat.add_mul] at this
  omega

/-- Of the table less is left past its next row, and no more at the start of the next row's lane. -/
theorem table_further {b k b' k' : Nat} {at_ : Option (Nat × Nat)} (at_eq : at_.getD (0, 0) = (b, k)) (mem : b' ∈ sub) (size : k' < s.size)
    (further : b < b' ∨ b = b' ∧ k ≤ k') :
    leftInTable s sub (some (b', k' + 1)) < leftInTable s sub at_ ∧
    (at_.isNone = false → leftInTable s sub (some (b', if b' = b then k else 0)) ≤ leftInTable s sub at_) := by
  have high := le_sum mem
  cases at_ with
  | none =>
    have : (sub.sum - b') * (s.size + 1) ≤ sub.sum * (s.size + 1) := Nat.mul_le_mul_right _ (Nat.sub_le _ _)
    simp only [leftInTable, width, Nat.add_mul] at *
    exact ⟨by omega, by simp⟩
  | some at_ =>
    simp only [Option.getD_some] at at_eq
    subst at_eq
    simp only [leftInTable]
    rcases further with low | ⟨e, k_⟩
    · have ne : b' ≠ b := by omega
      simp only [ne, ite_false]
      exact ⟨further_lane low high (by omega), fun _ => Nat.le_of_lt (further_lane low high (by omega))⟩
    · subst e
      simp only [ite_true]
      exact ⟨by omega, fun _ => Nat.le_refl _⟩

theorem table_width (at_ : Option (Nat × Nat)) : leftInTable s sub at_ ≤ width s sub := by
  cases at_ with
  | none => exact Nat.le_refl _
  | some at_ =>
    have : (sub.sum - at_.1) * (s.size + 1) ≤ sub.sum * (s.size + 1) := Nat.mul_le_mul_right _ (Nat.sub_le _ _)
    simp only [leftInTable, width, Nat.add_mul]
    omega

theorem next_table {t : Nat} (inside : t < s.tables) (at_ : Option (Nat × Nat)) :
    leftToScan s sub (some (t + 1, none)) < leftToScan s sub (some (t, at_)) := by
  have : s.tables - t = (s.tables - (t + 1)) + 1 := by omega
  simp only [leftToScan, leftInTable, this, Nat.add_mul]
  omega

/-- What a step does to what is left: less when the chunk goes on, no more when it stops, and less then too if it had got nowhere. -/
def Step.Further (s : Space) (sub : List Nat) (c : Chunk) : Step → Prop
  | .on c' => left s sub c'.pos < left s sub c.pos ∧ c'.pos.Subscribed sub
  | .stop c' => left s sub c'.pos ≤ left s sub c.pos ∧ (c.moved = false → left s sub c'.pos < left s sub c.pos) ∧ c'.pos.Subscribed sub
  | .done _ => True

theorem left_scan {c c' : Chunk} (round : c'.pos.round = c.pos.round) (at_ : c'.pos.at_ = c.pos.at_) (skip : c'.pos.skip = c.pos.skip) :
    left s sub c'.pos + leftToScan s sub c.pos.scan = left s sub c.pos + leftToScan s sub c'.pos.scan := by
  simp only [left, round, at_, skip]; omega

theorem give_pos (c : Chunk) (t k : Nat) : (c.give s sub cut t k).pos = c.pos := by
  unfold Chunk.give
  split <;> rfl

theorem scan_further {c : Chunk} {t : Nat} {at_ : Option (Nat × Nat)} (added : c.pos.Subscribed sub) (scan : c.pos.scan = some (t, at_)) :
    (scanStep s sub cut c t at_).Further s sub c := by
  have to (c' : Chunk) (scan' : Option (Nat × Option (Nat × Nat))) (pos : c'.pos = { c.pos with scan := scan' })
      (less : leftToScan s sub scan' < leftToScan s sub (some (t, at_))) : left s sub c'.pos < left s sub c.pos ∧ c'.pos.Subscribed sub := by
    have := left_scan (s := s) (sub := sub) (c := c) (c' := c') (by rw [pos]) (by rw [pos]) (by rw [pos])
    rw [scan, show c'.pos.scan = scan' by rw [pos]] at this
    exact ⟨by omega, by rw [pos]; exact added⟩
  unfold scanStep
  split
  · exact to _ none rfl (by simp only [leftToScan]; omega)
  rename_i inside
  have inside := Nat.lt_of_not_le inside
  split
  · exact to _ _ rfl (next_table inside at_)
  rename_i g here
  generalize eq : at_.getD (0, 0) = at'
  obtain ⟨b, k⟩ := at'
  have started : (if at_.isNone && g.drop then c.drop cut t g.range else c).pos = c.pos := by split <;> rfl
  have still (spent : (c.read cut || c.full cut) = true) : c.moved = true := by
    simp only [Chunk.read, Chunk.full, Bool.or_eq_true, Bool.and_eq_true] at spent
    rcases spent with h | h <;> exact h.1
  simp only
  split
  · split
    · rename_i spent
      simp only [Bool.and_eq_true] at spent
      exact ⟨Nat.le_refl _, fun no => by simp [still spent.2] at no, added⟩
    · exact to _ _ (by simp only [Chunk.scanTo, started]) (next_table inside at_)
  · rename_i b' k' next
    obtain ⟨mem, size, further⟩ := nextRow_further next
    have less := table_further (s := s) eq (lanes_in added here b' mem) size further
    split
    · rename_i spent
      have moved := still spent
      refine ⟨?_, fun no => by simp [moved] at no, by split <;> exact added⟩
      split
      · exact Nat.le_refl _
      · rename_i resumed
        have := left_scan (s := s) (sub := sub) (c := c) (c' := c.scanTo (some (t, some (b', if b' = b then k else 0)))) rfl rfl rfl
        have := less.2 (Bool.eq_false_iff.2 resumed)
        rw [scan] at *
        simp only [Chunk.scanTo, leftToScan] at *
        omega
    · exact to _ (some (t, some (b', k' + 1))) (by simp only [Chunk.scanTo, give_pos, started]) (by simp only [leftToScan]; omega)

theorem entry_pos {c c' : Chunk} {version : Nat} {e : Entry} (h : entryStep s sub cut c version e = some c') : c'.pos = c.pos := by
  unfold entryStep at h
  split at h
  · split at h
    · cases h; rfl
    split at h
    · cases h
    · cases h; rfl
  · split at h
    · cases h; rfl
    split at h
    · cases h
    · cases h; exact give_pos _ _ _

theorem entry_moved {c : Chunk} {version : Nat} {e : Entry} (h : entryStep s sub cut c version e = none) : c.moved = true := by
  have full (h : c.full cut = true) : c.moved = true := by simp only [Chunk.full, Bool.and_eq_true] at h; exact h.1
  unfold entryStep at h
  split at h <;>
  · split at h
    · cases h
    split at h
    · rename_i f; exact full f
    · cases h

theorem tail_further {c : Chunk} (added : c.pos.Subscribed sub) (scan : c.pos.scan = none) : (tailStep s sub cut c).Further s sub c := by
  unfold tailStep
  split
  · rename_i end_
    have end_ := List.getElem?_eq_none_iff.1 end_
    simp only
    split
    · rename_i entered
      -- A table that entered above the round's head lies at or below the log's
      have low : c.pos.round.to < s.log.length := by
        obtain ⟨t, _, scans⟩ := List.any_eq_true.1 entered
        simp only [Round.scans, Bool.and_eq_true, Option.all_some, decide_eq_true_eq] at scans
        omega
      have : left s sub ⟨⟨some c.pos.round.to, s.log.length, false, fun _ => none, []⟩, some (0, none), s.log.length, 0⟩ < left s sub c.pos := by
        simp only [left, low, ite_true, scan, Nat.lt_irrefl, ite_false, List.drop_length, leftInLog, leftToScan]
        omega
      exact ⟨Nat.le_of_lt this, fun _ => this, by simp [Position.Subscribed]⟩
    · trivial
  · rename_i commit here
    have rest : s.log.drop c.pos.at_ = commit :: s.log.drop (c.pos.at_ + 1) := by
      obtain ⟨lt, eq⟩ := List.getElem?_eq_some_iff.1 here
      rw [List.drop_eq_getElem_cons lt, eq]
    split
    · rename_i spent
      simp only [Chunk.read, Bool.and_eq_true] at spent
      exact ⟨Nat.le_refl _, fun no => by simp [spent.1.1] at no, added⟩
    split
    · exact ⟨by simp only [left, rest, leftInLog]; omega, added⟩
    · rename_i entry at_entry
      have inside := (List.getElem?_eq_some_iff.1 at_entry).1
      split
      · rename_i stop
        exact ⟨Nat.le_refl _, fun no => by simp [entry_moved stop] at no, added⟩
      · exact ⟨by simp only [left, rest, leftInLog]; omega, added⟩

theorem step_further {c : Chunk} (added : c.pos.Subscribed sub) : (step s sub cut c).Further s sub c := by
  unfold step
  split
  · rename_i scan; exact scan_further added scan
  · rename_i scan; exact tail_further added scan

/-- A chunk with fuel for all that is left brings the device to the head, or stops of its own, with less left. -/
theorem steps_further : ∀ (fuel : Nat) {c : Chunk}, c.pos.Subscribed sub → left s sub c.pos < fuel →
    (steps s sub cut fuel c).2 = true ∨
    left s sub (steps s sub cut fuel c).1.pos ≤ left s sub c.pos ∧
    (c.moved = false → left s sub (steps s sub cut fuel c).1.pos < left s sub c.pos) ∧
    (steps s sub cut fuel c).1.pos.Subscribed sub ∧
    ∃ c₀, step s sub cut c₀ = .stop (steps s sub cut fuel c).1
  | 0, _, _, h => by omega
  | fuel + 1, c, added, enough => by
    have := step_further (s := s) (cut := cut) added
    unfold steps
    split
    · rename_i eq; rw [eq] at this
      obtain ⟨less, added⟩ := this
      rcases steps_further fuel added (by omega) with done | ⟨le, _, rest⟩
      · exact .inl done
      · exact .inr ⟨by omega, fun _ => by omega, rest⟩
    · rename_i eq; rw [eq] at this
      exact .inr ⟨this.1, this.2.1, this.2.2, c, eq⟩
    · exact .inl rfl

end Pull
