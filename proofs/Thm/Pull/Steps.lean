import Thm.Pull.Right

/-! # Each step of a chunk keeps what a pull keeps true -/

namespace Pull

variable {s : Space} {sub : List Nat} {cut : Cut} {d₀ : Device}

/-- The device once it applied operations. -/
def Device.land (d : Device) (ops : List Op) : Device := ops.foldl Device.apply d

theorem Device.land_add (d : Device) (ops : List Op) (op : Op) : d.land (ops ++ [op]) = (d.land ops).apply op := by
  simp [Device.land]

/-- What is true of a chunk being built, for a device that held `d₀` before it. -/
structure Chunk.Right (s : Space) (sub : List Nat) (d₀ : Device) (c : Chunk) : Prop where
  rows : Pull.Right s sub c.pos (d₀.land c.ops)
  sent : ∀ t k, (t, k) ∈ c.sent → d₀.land c.ops t k = s.shown sub t k

/-- What is true once a step was taken. -/
def Step.Right (s : Space) (sub : List Nat) (d₀ : Device) : Step → Prop
  | .on c => c.Right s sub d₀
  | .stop c => Pull.Right s sub c.pos (d₀.land c.ops)
  | .done c => ∀ t k, d₀.land c.ops t k = s.shown sub t k

theorem drop_other {d : Device} {t t' k : Nat} {r : Range} (h : t' ≠ t) : d.apply (.drop t r) t' k = d t' k := by
  simp [Device.apply, h]

theorem drop_in {d : Device} {t k : Nat} {r : Range} (h : r.holds k = true) : d.apply (.drop t r) t k = none := by
  simp [Device.apply, h]

theorem drop_out {d : Device} {t k : Nat} {r : Range} (h : r.holds k = false) : d.apply (.drop t r) t k = d t k := by
  simp [Device.apply, h]

theorem drop_rows (c : Chunk) (t : Nat) (r : Range) : d₀.land (c.drop cut t r).ops = (d₀.land c.ops).apply (.drop t r) := by
  simp [Chunk.drop, Chunk.add, Device.land_add]

theorem drop_sent {c : Chunk} (h : ∀ t k, (t, k) ∈ c.sent → d₀.land c.ops t k = s.shown sub t k) (t : Nat) (r : Range) :
    ∀ t' k, (t', k) ∈ (c.drop cut t r).sent → d₀.land (c.drop cut t r).ops t' k = s.shown sub t' k := fun t' k m => by
  simp only [Chunk.drop, Chunk.add, List.mem_filter, decide_eq_true_eq] at m
  rw [drop_rows, drop_other m.2, h t' k m.1]

/-- Sending a row brings the device to what the space shows it there, and leaves the rest. -/
theorem give_rows {c : Chunk} (h : ∀ t k, (t, k) ∈ c.sent → d₀.land c.ops t k = s.shown sub t k) (t k t' k' : Nat) :
    d₀.land (c.give s sub cut t k).ops t' k' = if t' = t ∧ k' = k then s.shown sub t k else d₀.land c.ops t' k' := by
  unfold Chunk.give
  split
  · rename_i sent
    split
    · rename_i same; rw [same.1, same.2]; exact h t k (by simpa using sent)
    · rfl
  · simp only [Chunk.add, Device.land_add]
    split
    · rename_i v shown; simp only [Device.apply, shown]
    · rename_i shown; simp only [Device.apply, shown]

theorem give_sent {c : Chunk} (h : ∀ t k, (t, k) ∈ c.sent → d₀.land c.ops t k = s.shown sub t k) (t k : Nat) :
    ∀ t' k', (t', k') ∈ (c.give s sub cut t k).sent → d₀.land (c.give s sub cut t k).ops t' k' = s.shown sub t' k' := fun t' k' m => by
  rw [give_rows h]
  split
  · rename_i same; rw [same.1, same.2]
  · rename_i other
    refine h t' k' ?_
    unfold Chunk.give at m
    split at m
    · exact m
    · rcases List.mem_cons.1 m with e | m
      · cases e; exact absurd ⟨rfl, rfl⟩ other
      · exact m

/-- The pull stands elsewhere in its scan, all else being as it was. -/
theorem Right.scanTo {p : Position} {d d' : Device} (h : Pull.Right s sub p d) (scan : Option (Nat × Option (Nat × Nat)))
    (settled : ∀ t k, Settled s sub p t k (d t k) → Settled s sub { p with scan } t k (d' t k)) :
    Pull.Right s sub { p with scan } d' :=
  ⟨⟨h.1.at_, h.1.skip, h.1.to, h.1.from_, h.1.ranges, h.1.added⟩, fun t k => (h.2 t k).imp_right (·.imp_right (settled t k))⟩

theorem Settled.other {p : Position} {t₀ t k : Nat} {at_ at' : Option (Nat × Nat)} {held : Option Nat} (scan : p.scan = some (t₀, at_))
    (other : t ≠ t₀) (h : Settled s sub p t k held) : Settled s sub { p with scan := some (t₀, at') } t k held := by
  simpa [Settled, scan, other] using h

theorem Settled.past {p : Position} {t₀ t k : Nat} {at_ : Option (Nat × Nat)} {held : Option Nat} (scan : p.scan = some (t₀, at_))
    (other : t ≠ t₀) (h : Settled s sub p t k held) : Settled s sub { p with scan := some (t₀ + 1, none) } t k held := by
  unfold Settled at h ⊢
  simp only [scan] at h
  by_cases low : t < t₀
  · simpa [low, Nat.lt_succ_of_lt low] using h
  · have : ¬ t < t₀ + 1 := by omega
    simpa [low, this, other] using h

theorem scan_right {c : Chunk} {t₀ : Nat} {at_ : Option (Nat × Nat)} (sorted : sub.Pairwise (· < ·)) (sound : s.Sound)
    (h : c.Right s sub d₀) (scan : c.pos.scan = some (t₀, at_)) : (scanStep s sub cut c t₀ at_).Right s sub d₀ := by
  obtain ⟨right, sent⟩ := h
  unfold scanStep
  split
  · -- Past the last table
    rename_i last
    refine ⟨right.scanTo none fun t k h => ?_, sent⟩
    unfold Settled at h ⊢
    simp only [scan] at h
    split at h
    · exact h
    · rename_i high
      have off : s.synced t = false := by
        by_cases y : s.synced t = true
        · have := (sound.tables t y).1; omega
        · simpa using y
      have : region s sub c.pos.round t = none := by
        simp [region, Round.scans, off, right.1.ranges t (by omega)]
      simp only [this] at h
      exact h
  · split
    · -- A table the round does not scan
      rename_i none_
      refine ⟨right.scanTo _ fun t k h => ?_, sent⟩
      by_cases other : t = t₀
      · subst other
        simp [Settled, scan, none_] at h
        simp only [Settled, Nat.lt_succ_self, ite_true]
        exact h
      · exact h.past scan other
    · rename_i g some_
      obtain ⟨order, lanes, held, dropped, all⟩ := region_spec some_ sorted right.1.added
      -- The device once the range was dropped, if it is
      let c' := if at_.isNone && g.drop then c.drop cut t₀ g.range else c
      have sent' : ∀ t k, (t, k) ∈ c'.sent → d₀.land c'.ops t k = s.shown sub t k := by
        by_cases y : (at_.isNone && g.drop) = true
        · simp only [c', y, ite_true]; exact drop_sent sent _ _
        · simp only [c', y]; exact sent
      have elsewhere : ∀ t k, t ≠ t₀ → d₀.land c'.ops t k = d₀.land c.ops t k := fun t k other => by
        by_cases y : (at_.isNone && g.drop) = true
        · simp only [c', y, ite_true, drop_rows]; exact drop_other other
        · simp only [c', y]; rfl
      let b₀ := (at_.getD (0, 0)).1
      let k₀ := (at_.getD (0, 0)).2
      have start : ∀ k, at_.isSome = false → ∀ b, ¬ PassedAt b₀ k₀ b k := fun k n b => by
        cases at_ with
        | none => simp [PassedAt, b₀, k₀]
        | some => simp at n
      -- What it then holds at the table's rows
      have outside : ∀ k, g.range.holds k = false → Settled s sub c.pos t₀ k (d₀.land c.ops t₀ k) → d₀.land c'.ops t₀ k = s.shown sub t₀ k :=
        fun k out h => by
          simp [Settled, scan, some_, out] at h
          by_cases y : (at_.isNone && g.drop) = true
          · simp only [c', y, ite_true, drop_rows]; rw [drop_out out, h]
          · simp only [c', y]; exact h
      have inside : ∀ k, g.range.holds k = true → Settled s sub c.pos t₀ k (d₀.land c.ops t₀ k) →
          d₀.land c'.ops t₀ k = s.shown (passed g b₀ k₀ k) t₀ k := fun k in_ h => by
        simp only [Settled, scan, some_, in_, Nat.lt_irrefl, ite_false, ite_true, true_and] at h
        by_cases started : at_.isSome = true
        · simp only [started, ite_true] at h
          have : (at_.isNone && g.drop) = false := by cases at_ <;> simp_all
          simp only [c', this]; exact h
        · have n : at_.isSome = false := by simpa using started
          have same : s.shown (passed g b₀ k₀ k) t₀ k = s.shown g.held t₀ k := shown_congr fun _ => by
            constructor
            · rintro ⟨b, m, p⟩
              rcases mem_passed.1 p with p | p
              · exact ⟨b, m, p⟩
              · exact absurd p.2 (start k n b)
            · rintro ⟨b, m, p⟩; exact ⟨b, m, mem_passed.2 (.inl p)⟩
          simp only [n] at h
          rw [same]
          by_cases drops : g.drop = true
          · have y : (at_.isNone && g.drop) = true := by cases at_ <;> simp_all
            simp only [c', y, ite_true, drop_rows]
            rw [drop_in in_, dropped drops]
            exact (shown_none (by simp)).symm
          · have y : (at_.isNone && g.drop) = false := by simp [drops]
            simp only [c', y]
            exact (h.resolve_left drops)
      have moves : ∀ {b₁ k₁ k : Nat}, (∀ b ∈ g.lanes, ¬ PassedAt b₀ k₀ b k → PassedAt b₁ k₁ b k → b ∉ s.own t₀ k) →
          (∀ b, PassedAt b₀ k₀ b k → PassedAt b₁ k₁ b k) → s.shown (passed g b₀ k₀ k) t₀ k = s.shown (passed g b₁ k₁ k) t₀ k :=
        fun none_ more => shown_congr fun _ => by
          constructor
          · rintro ⟨b, m, p⟩; exact ⟨b, m, mem_passed.2 ((mem_passed.1 p).imp_right fun p => ⟨p.1, more b p.2⟩)⟩
          · rintro ⟨b, m, p⟩
            refine ⟨b, m, mem_passed.2 ((mem_passed.1 p).imp_right fun p => ⟨p.1, ?_⟩)⟩
            exact Classical.byContradiction fun n => none_ b p.1 n p.2 m
      show Step.Right s sub d₀ (match nextRow s g t₀ b₀ k₀ g.lanes with
        | none => if at_.isNone && (c.read cut || c.full cut) then .stop c else .on (c'.scanTo (some (t₀ + 1, none)))
        | some (b', k') =>
          if c.read cut || c.full cut then .stop (if at_.isNone then c else c.scanTo (some (t₀, some (b', if b' = b₀ then k₀ else 0))))
          else .on { (c'.give s sub cut t₀ k').scanTo (some (t₀, some (b', k' + 1))) with moved := true })
      have pos : c'.pos = c.pos := by
        by_cases y : (at_.isNone && g.drop) = true
        · simp only [c', y, ite_true]; rfl
        · simp only [c', y]; rfl
      split
      · -- No row is left of the table
        rename_i last
        split
        · exact right
        · refine ⟨?_, sent'⟩
          show Pull.Right s sub { c'.pos with scan := _ } (d₀.land c'.ops)
          rw [pos]
          refine right.scanTo _ fun t k h => ?_
          by_cases other : t = t₀
          · subst other
            have : d₀.land c'.ops t k = s.shown sub t k := by
              by_cases in_ : g.range.holds k = true
              · rw [inside k in_ h]
                refine shown_congr fun synced => ?_
                constructor
                · rintro ⟨b, m, p⟩; exact ⟨b, m, passed_sub lanes held _ _ _ b p⟩
                · rintro ⟨b, m, p⟩
                  refine ⟨b, m, mem_passed.2 ?_⟩
                  rcases all synced b p (sound.covers t k b m) with l | l
                  · refine .inr ⟨l, Classical.byContradiction fun n => ?_⟩
                    exact hit_none (nextRow_none (sound.size t) last b l n) in_ m
                  · exact .inl l
              · exact outside k (by simpa using in_) h
            simp [Settled, this]
          · rw [elsewhere t k other]; exact h.past scan other
      · rename_i b' k' next
        obtain ⟨lane, _, new, found, between⟩ := nextRow_some (sound.size t₀) order next
        obtain ⟨mem, in'⟩ := hit_some found
        split
        · -- The chunk ends before the row
          by_cases started : at_.isSome = true
          · have n : at_.isNone = false := by cases at_ <;> simp_all
            simp only [n]
            refine right.scanTo _ fun t k h => ?_
            by_cases other : t = t₀
            · subst other
              by_cases in_ : g.range.holds k = true
              · have y : (at_.isNone && g.drop) = false := by simp [n]
                have is := inside k in_ h
                simp only [c', y] at is
                simp only [Settled, some_, in_, Nat.lt_irrefl, ite_false, ite_true, Option.isSome_some, and_self, Option.getD_some]
                refine Eq.trans is (moves (fun b l n p => hit_none (between b l k n ?_) in_) fun b p => ?_)
                · simp only [PassedAt] at new p n ⊢; split at p <;> omega
                · simp only [PassedAt] at new p ⊢; split <;> omega
              · simp only [Bool.not_eq_true] at in_
                simp [Settled, scan, some_, in_] at h
                simp only [Settled, some_, in_, Nat.lt_irrefl, ite_false, Bool.false_eq_true]
                exact h
            · exact h.other scan other
          · have n : at_.isNone = true := by cases at_ <;> simp_all
            simp only [n, ite_true]; exact right
        · -- The row is sent
          have given := give_rows (cut := cut) sent' t₀ k'
          refine ⟨?_, give_sent sent' t₀ k'⟩
          have pos' : (c'.give s sub cut t₀ k').pos = c.pos := by
            rw [← pos]; unfold Chunk.give; split <;> rfl
          show Pull.Right s sub { (c'.give s sub cut t₀ k').pos with scan := _ } (d₀.land (c'.give s sub cut t₀ k').ops)
          rw [pos']
          refine right.scanTo _ fun t k h => ?_
          rw [given]
          by_cases other : t = t₀
          · subst other
            by_cases in_ : g.range.holds k = true
            · simp only [Settled, some_, in_, Nat.lt_irrefl, ite_false, ite_true, Option.isSome_some, and_self, Option.getD_some, true_and]
              split
              · rename_i same
                subst same
                refine shown_congr fun _ => ?_
                have here : b' ∈ passed g b' (k + 1) k := mem_passed.2 (.inr ⟨lane, .inr ⟨rfl, Nat.lt_succ_self k⟩⟩)
                exact ⟨fun _ => ⟨b', mem, here⟩, fun _ => ⟨b', mem, lanes b' lane⟩⟩
              · rename_i differs
                rw [inside k in_ h]
                refine moves (fun b l n p => hit_none (between b l k n ?_) in_) fun b p => ?_
                · simp only [PassedAt] at p ⊢; omega
                · simp only [PassedAt] at new p ⊢; omega
            · simp only [Bool.not_eq_true] at in_
              have : k ≠ k' := fun e => by rw [e, in'] at in_; cases in_
              simp [Settled, some_, in_, this, outside k in_ h]
          · simp only [other, false_and, ite_false, elsewhere t k other]
            exact h.other scan other

/-- The walk past an entry: the rows it brings are as the space shows them, and no other changes. -/
theorem entry_right {c c' : Chunk} {i : Nat} {commit : List Entry} {e : Entry} (sound : s.Sound) (h : c.Right s sub d₀)
    (scan : c.pos.scan = none) (at_commit : s.log[c.pos.at_]? = some commit) (at_entry : commit[c.pos.skip]? = some e)
    (step : entryStep s sub cut c (c.pos.at_ + 1) e = some c') :
    ({ c' with pos := { c.pos with skip := c.pos.skip + 1 }, moved := true, steps := i } : Chunk).Right s sub d₀ := by
  obtain ⟨right, sent⟩ := h
  have inside := (List.getElem?_eq_some_iff.1 at_commit).1
  -- What the entry must do for the rest to follow
  suffices goal : (∀ t k, (t, k) ∈ c'.sent → d₀.land c'.ops t k = s.shown sub t k) ∧
      ∀ t k, (s.synced t = true ∧ c.pos.round.to < s.since t) ∨
        d₀.land c'.ops t k = s.shown sub t k ∨ ¬ Brings s sub c.pos.round (c.pos.at_ + 1) t k e ∧ d₀.land c'.ops t k = d₀.land c.ops t k by
    refine ⟨⟨⟨right.1.at_, .inr inside, right.1.to, right.1.from_, right.1.ranges, right.1.added⟩, fun t k => ?_⟩, goal.1⟩
    rcases goal.2 t k with late | shown | ⟨not, same⟩
    · exact .inl late
    · refine .inr (.inr ?_)
      simp only [Settled, scan]; exact shown
    · rcases right.2 t k with late | due | settled
      · exact .inl late
      · obtain ⟨i, j, c₁, e₁, ic, je, ahead, brings⟩ := due
        refine .inr (.inl ⟨i, j, c₁, e₁, ic, je, ?_, brings⟩)
        rcases ahead with ahead | ⟨eq, ahead⟩
        · exact .inl ahead
        · refine .inr ⟨eq, Nat.lt_of_le_of_ne ahead fun e' => ?_⟩
          subst eq
          rw [at_commit] at ic
          cases ic
          rw [← e', at_entry] at je
          cases je
          exact not brings
      · refine .inr (.inr ?_)
        simp only [Settled, scan] at settled ⊢
        exact same.trans settled
  cases e with
  | leave t' =>
    simp only [entryStep] at step
    split at step
    · rename_i skips
      cases step
      refine ⟨sent, fun t k => .inr (.inr ⟨fun b => ?_, rfl⟩)⟩
      simp only [skipped, Round.scans, Bool.and_eq_true] at skips
      obtain ⟨rfl, off⟩ := b
      rw [off] at skips
      simp at skips
    · rename_i goes
      split at step
      · cases step
      · cases step
        refine ⟨drop_sent sent _ _, fun t k => ?_⟩
        rw [drop_rows]
        by_cases other : t = t'
        · subst other
          rw [drop_in (by simp [Range.holds, Range.whole])]
          by_cases synced : s.synced t = true
          · -- It entered again, after what this round scans
            have entered := sound.left _ _ _ _ at_commit at_entry synced
            have old := right.1.from_
            refine .inl ⟨synced, Classical.byContradiction fun n => goes ?_⟩
            simp only [skipped, Round.scans, synced, Bool.true_and, Bool.and_eq_true, decide_eq_true_eq]
            refine ⟨⟨?_, Nat.le_of_not_lt n⟩, Nat.le_of_lt entered⟩
            cases from_ : c.pos.round.from_ with
            | none => rfl
            | some v => simp only [from_, Option.all_some, decide_eq_true_eq] at old ⊢; omega
          · exact .inr (.inl (by simp [Space.shown, synced]))
        · exact .inr (.inr ⟨fun b => other b.1.symm, drop_other other⟩)
  | row t' k' own =>
    simp only [entryStep] at step
    split at step
    · rename_i passes
      cases step
      refine ⟨sent, fun t k => ?_⟩
      by_cases brings : Brings s sub c.pos.round (c.pos.at_ + 1) t k (.row t' k' own)
      · obtain ⟨rfl, rfl, synced, ⟨b, m, n⟩, skips⟩ := brings
        have meets : own.any (sub.contains ·) = true := List.any_eq_true.2 ⟨b, m, by simpa using n⟩
        simp only [skips, synced, meets, Bool.not_true, Bool.or_false, Bool.false_or] at passes
        exact .inr (.inl (sent _ _ (by simpa using passes)))
      · exact .inr (.inr ⟨brings, rfl⟩)
    · split at step
      · cases step
      · cases step
        refine ⟨give_sent sent _ _, fun t k => ?_⟩
        rw [give_rows sent]
        split
        · rename_i same; rw [same.1, same.2]; exact .inr (.inl rfl)
        · rename_i other; exact .inr (.inr ⟨fun b => other ⟨b.1.symm, b.2.1.symm⟩, rfl⟩)

theorem tail_right {c : Chunk} (sound : s.Sound) (h : c.Right s sub d₀) (scan : c.pos.scan = none) :
    (tailStep s sub cut c).Right s sub d₀ := by
  obtain ⟨right, sent⟩ := h
  unfold tailStep
  split
  · -- At the head
    rename_i head
    have over : s.log.length ≤ c.pos.at_ := List.getElem?_eq_none_iff.1 head
    have none_ : ∀ t k, ¬ Due s sub c.pos t k := fun t k ⟨i, _, _, _, ic, _, ahead, _⟩ => by
      have := (List.getElem?_eq_some_iff.1 ic).1
      unfold Ahead at ahead
      omega
    have shown : ∀ t k, ¬ (s.synced t = true ∧ c.pos.round.to < s.since t) → d₀.land c.ops t k = s.shown sub t k := fun t k n => by
      have := ((right.2 t k).resolve_left n).resolve_left (none_ t k)
      simpa only [Settled, scan] using this
    simp only
    split
    · refine ⟨⟨Nat.le_refl _, .inl rfl, Nat.le_refl _, by simpa using right.1.to, fun _ _ => rfl, .nil, by simp⟩, fun t k => .inr (.inr ?_)⟩
      by_cases enters : s.synced t = true ∧ c.pos.round.to < s.since t
      · have := (sound.tables t enters.1).2
        simp [Settled, region, Round.scans, enters, this, Range.holds, Range.whole]
      · have scans : (s.synced t && decide (c.pos.round.to < s.since t)) = false := by simpa using enters
        simp [Settled, region, Round.scans, scans, shown t k enters]
    · rename_i all
      refine fun t k => shown t k fun enters => all ?_
      have := sound.tables t enters.1
      simp only [List.any_eq_true, List.mem_range]
      exact ⟨t, this.1, by simp [Round.scans, enters, this.2]⟩
  · rename_i commit at_commit
    have inside := (List.getElem?_eq_some_iff.1 at_commit).1
    split
    · exact right
    · split
      · -- Past the commit
        rename_i last
        have over : commit.length ≤ c.pos.skip := List.getElem?_eq_none_iff.1 last
        refine ⟨⟨⟨inside, .inl rfl, right.1.to, ?_, right.1.ranges, right.1.added⟩, fun t k => ?_⟩, sent⟩
        · have := right.1.from_
          cases from_ : c.pos.round.from_ with
          | none => rfl
          | some v => simp only [from_, Option.all_some, decide_eq_true_eq] at this ⊢; omega
        · refine (right.2 t k).imp_right (·.imp ?_ ?_)
          · rintro ⟨i, j, c₁, e, ic, je, ahead, brings⟩
            refine ⟨i, j, c₁, e, ic, je, ?_, brings⟩
            rcases ahead with ahead | ⟨eq, ahead⟩
            · simp only [Ahead]; omega
            · subst eq
              rw [at_commit] at ic
              cases ic
              have := (List.getElem?_eq_some_iff.1 je).1
              omega
          · intro h; simpa only [Settled, scan] using h
      · rename_i e at_entry
        split
        · exact right
        · rename_i c' step
          exact entry_right sound ⟨right, sent⟩ scan at_commit at_entry step

/-- A step keeps what a pull keeps true. -/
theorem step_right {c : Chunk} (sorted : sub.Pairwise (· < ·)) (sound : s.Sound) (h : c.Right s sub d₀) :
    (step s sub cut c).Right s sub d₀ := by
  unfold step
  split
  · rename_i scan; exact scan_right sorted sound h scan
  · rename_i scan; exact tail_right sound h scan

theorem steps_right (sorted : sub.Pairwise (· < ·)) (sound : s.Sound) :
    ∀ (fuel : Nat) {c : Chunk}, c.Right s sub d₀ →
      if (steps s sub cut fuel c).2 then ∀ t k, d₀.land (steps s sub cut fuel c).1.ops t k = s.shown sub t k
      else Pull.Right s sub (steps s sub cut fuel c).1.pos (d₀.land (steps s sub cut fuel c).1.ops)
  | 0, c, h => by simpa [steps] using h.rows
  | fuel + 1, c, h => by
    have kept := step_right (cut := cut) sorted sound h
    unfold steps
    split
    · rename_i on; rw [on] at kept; exact steps_right sorted sound fuel kept
    · rename_i on; rw [on] at kept; simpa [Step.Right] using kept
    · rename_i on; rw [on] at kept; simpa [Step.Right] using kept

end Pull
