import Spec.Rebase

/-!
# The rules of a device's own writes, as theorems

1. A device shows the cloud's rows with its pending writes done on them in order, whatever it wrote and whatever landed, in any order
   (`shows`): so once the cloud confirmed all, just the cloud's rows (`settles`), and the same as any device with the same rows from the
   cloud and the same writes (`alike`).
2. A write stays pending, with its number, until the cloud confirms it, and no other goes with it, also one that changes nothing here
   for now (`kept`, `writes_kept`).
3. Undoing always works, so landing never stops, as long as only the app's own writes and the cloud change the rows (`lands`). If something
   else changed them so that it does not, the device keeps its writes and asks for every row (`asks`), and these landing leave it right
   (`mends`), as if nothing had happened.
4. Giving up the pending writes leaves just the cloud's rows, or no row if they do not come undone, and asks for every row (`discards`,
   `discards_all`).
5. A write is what the app's statements came to (`recorded`). It leaves no row it made or changed referring to one that is not there
   (`refers`), and deletes just the rows it names and those that refer to them, and so on (`deletes`).

Taken as given: a write names only rows there can be (`Within`), which `changes` does (`changes_within`), and rows have the columns of
their table (`Wide`).
-/

namespace Rebase

variable {S : Schema}

/-- The changes name rows there can be. -/
def Within (S : Schema) (cs : List Change) : Prop := ∀ c ∈ cs, c.key ∈ S.keys

theorem upserts_other : ∀ {cs : List Change} {db : Db} {k : Key}, (∀ c ∈ cs, c.key ≠ k) → cs.foldl (upsert S) db k = db k
  | [], _, _, _ => rfl
  | c :: cs, db, k, h => by
    rw [List.foldl_cons, upserts_other fun c m => h c (List.mem_cons_of_mem _ m)]
    have : ¬ k = c.key := fun e => h c List.mem_cons_self e.symm
    simp [upsert, this]

theorem gone_within {db : Db} : ∀ {n : Nat} {keys : List Key}, (∀ k ∈ keys, k ∈ S.keys) → ∀ k ∈ gone S db n keys, k ∈ S.keys
  | 0, _, h => h
  | n + 1, keys, h => by
    unfold gone
    simp only
    split
    · exact h
    · refine gone_within fun k m => ?_
      rcases List.mem_append.1 m with m | m
      · exact h k m
      · exact (List.mem_filter.1 m).1

/-- A write changes only rows there can be. -/
theorem write_within {db after : Db} {cs : List Change} (within : Within S cs) (h : write S db cs = some after) {k : Key}
    (out : k ∉ S.keys) : after k = db k := by
  unfold write made at h
  simp only at h
  split at h
  · cases h
    have others : cs.foldl (upsert S) db k = db k := upserts_other fun c m e => out (e ▸ within c m)
    have kept : k ∉ gone S (cs.foldl (upsert S) db) S.keys.length (cs.filterMap (·.deletes (cs.foldl (upsert S) db))) := by
      refine fun m => out (gone_within (fun x is => ?_) k m)
      obtain ⟨c, is, eq⟩ := List.mem_filterMap.1 is
      cases c with
      | del key =>
        simp only [Change.deletes] at eq
        split at eq
        · cases eq; exact within _ is
        · cases eq
      | put _ _ => cases eq
      | patch _ _ => cases eq
    simp [kept, others]
  · cases h

theorem putBack_self : ∀ (before after : Row), putBack before after after = some before
  | [], _ => by simp [putBack]
  | _ :: _, [] => by simp [putBack]
  | b :: bs, a :: as => by
    simp only [putBack, putBack_self bs as, Option.map_some]
    split
    · rename_i h; rw [h]
    · simp

theorem Edit.undo_self (e : Edit) : e.undo e.after = some e.before := by
  obtain ⟨key, before, after⟩ := e
  cases before <;> cases after <;> simp [Edit.undo, putBack_self]

/-- A record undoes what it records. -/
theorem undo_diff {before after : Db} (same : ∀ k, k ∉ S.keys → after k = before k) : undo after (diff S before after) = some before := by
  unfold undo
  have all : (diff S before after).all (fun e => (e.undo (after e.key)).isSome) = true := by
    refine List.all_eq_true.2 fun e m => ?_
    obtain ⟨k, _, eq⟩ := List.mem_map.1 m
    subst eq
    simp [Edit.undo_self ⟨k, before k, after k⟩]
  simp only [all, ite_true, Option.some.injEq]
  funext k
  split
  · rename_i e found
    have key : e.key = k := by simpa using List.find?_some found
    obtain ⟨k', _, eq⟩ := List.mem_map.1 (List.mem_of_find?_eq_some found)
    subst eq
    simp only at key
    subst key
    simp [Edit.undo_self ⟨k', before k', after k'⟩]
  · rename_i none_
    by_cases is : k ∈ S.keys
    · by_cases differs : before k = after k
      · exact differs.symm
      · have := List.find?_eq_none.1 none_ ⟨k, before k, after k⟩
          (List.mem_map.2 ⟨k, List.mem_filter.2 ⟨is, by simpa using differs⟩, rfl⟩)
        simp at this
    · exact same k is

theorem undo_nothing (db : Db) : undo db [] = some db := by simp [undo]

theorem replay_undone {db : Db} {p : Pending} (within : Within S p.changes) :
    undo (replay S db p).1 (replay S db p).2.record = some db := by
  unfold replay
  split
  · rename_i after h; exact undo_diff fun k out => write_within within h out
  · exact undo_nothing db

/-- Writes done one after another come undone from the last to the first. -/
theorem replayAll_undone : ∀ {ps : List Pending} {db : Db}, (∀ p ∈ ps, Within S p.changes) →
    undoAll (replayAll S db ps).1 (replayAll S db ps).2 = some db
  | [], _, _ => rfl
  | p :: ps, db, within => by
    have first := replay_undone (db := db) (within p List.mem_cons_self)
    have rest := replayAll_undone (db := (replay S db p).1) fun q m => within q (List.mem_cons_of_mem _ m)
    unfold undoAll at rest ⊢
    simp only [replayAll, List.foldr_cons, rest, Option.bind_some, first]

/-- What a write is, whatever it changed here. -/
def Pending.what (p : Pending) : Nat × Nat × List Change := (p.client, p.id, p.changes)

theorem replayAll_what : ∀ {ps : List Pending} {db : Db}, (replayAll S db ps).2.map (·.what) = ps.map (·.what)
  | [], _ => rfl
  | p :: ps, db => by
    simp only [replayAll, List.map_cons, replayAll_what, List.cons.injEq, and_true]
    unfold replay
    split <;> rfl

/-- What a write does depends on what it is alone, not on what was recorded of it before. -/
theorem replayAll_congr : ∀ {ps qs : List Pending} {db : Db}, ps.map (·.what) = qs.map (·.what) → replayAll S db ps = replayAll S db qs
  | [], [], _, _ => rfl
  | [], _ :: _, _, h => by cases h
  | _ :: _, [], _, h => by cases h
  | p :: ps, q :: qs, db, h => by
    simp only [List.map_cons, List.cons.injEq, Pending.what, Prod.mk.injEq] at h
    obtain ⟨⟨client, id, changes⟩, rest⟩ := h
    have : replay S db p = replay S db q := by simp only [replay, client, id, changes]
    simp only [replayAll, this, replayAll_congr (ps := ps) (qs := qs) (by simpa [Pending.what] using rest)]

theorem replayAll_append : ∀ {ps qs : List Pending} {db : Db}, replayAll S db (ps ++ qs) =
    ((replayAll S (replayAll S db ps).1 qs).1, (replayAll S db ps).2 ++ (replayAll S (replayAll S db ps).1 qs).2)
  | [], _, _ => rfl
  | p :: ps, qs, db => by simp only [List.cons_append, replayAll, replayAll_append]

theorem changes_within (before after : Db) : Within S (changes S before after) := fun c m => by
  obtain ⟨k, is, eq⟩ := List.mem_filterMap.1 m
  split at eq
  · cases eq; exact is
  · cases eq; exact is
  · split at eq
    · cases eq
    · cases eq; exact is
  · cases eq

/-- A device shows its pending writes done on the cloud's rows `base`, and has them on record so. -/
def Shows (S : Schema) (base : Db) (d : Device) : Prop :=
  (∀ p ∈ d.pending, Within S p.changes) ∧ replayAll S base d.pending = (d.rows, d.pending)

/-- What can happen to a device, with the rows of the cloud it holds: it starts with none, the app writes, changes land, the app opens
again, and it gives up its pending writes. -/
inductive Reached (S : Schema) : Db → Device → Prop where
  | start : Reached S (fun _ => none) ⟨fun _ => none, [], true⟩
  | wrote {base : Db} {d d' : Device} (client id : Nat) (body : Db) : Reached S base d → d.wrote S client id body = some d' → Reached S base d'
  | landed {base : Db} {d : Device} (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) : Reached S base d →
      Reached S (ops.foldl Db.apply base) (d.land S chunked ops confirmed)
  | opened {base : Db} {d : Device} : Reached S base d → Reached S base (d.opened S)
  | discarded {base : Db} {d : Device} : Reached S base d → Reached S base d.discard

theorem Shows.undone {base : Db} {d : Device} (h : Shows S base d) : undoAll d.rows d.pending = some base := by
  have := replayAll_undone (db := base) h.1
  rwa [h.2] at this

theorem waiting_within {ps : List Pending} (confirmed : Nat → Nat) (h : ∀ p ∈ ps, Within S p.changes) :
    ∀ p ∈ waiting confirmed ps, Within S p.changes := fun p m => h p (List.mem_filter.1 m).1

theorem replayAll_shows {ps : List Pending} (within : ∀ p ∈ ps, Within S p.changes) (base : Db) (asks : Bool) :
    Shows S base ⟨(replayAll S base ps).1, (replayAll S base ps).2, asks⟩ := by
  refine ⟨fun p m => ?_, replayAll_congr (replayAll_what (db := base))⟩
  have : p.what ∈ ps.map (·.what) := replayAll_what (S := S) (db := base) ▸ List.mem_map_of_mem m
  obtain ⟨q, is, eq⟩ := List.mem_map.1 this
  have : q.changes = p.changes := by simp only [Pending.what, Prod.mk.injEq] at eq; exact eq.2.2
  exact this ▸ within q is

/-- Starting with `clear`, the rows before do not matter. -/
theorem cleared {ops : List Op} (h : full ops = true) (a b : Db) : ops.foldl Db.apply a = ops.foldl Db.apply b := by
  cases ops with
  | nil => simp [full] at h
  | cons op ops => simp only [full, List.head?_cons, Option.some.injEq, decide_eq_true_eq] at h; subst h; rfl

/-- Rule 3: whatever comes from the cloud is taken. -/
theorem lands {base : Db} {d : Device} (h : Shows S base d) (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) :
    (d.take S chunked ops confirmed).isSome := by
  unfold Device.take
  split
  · rfl
  · rw [h.undone]; split <;> rfl

theorem Shows.landed {base : Db} {d : Device} (h : Shows S base d) (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) :
    Shows S (ops.foldl Db.apply base) (d.land S chunked ops confirmed) := by
  unfold Device.land Device.take
  split
  · rename_i still
    simp only [Bool.and_eq_true, List.isEmpty_iff] at still
    rw [still.1.1]; exact h
  · split
    · rename_i all
      rw [cleared all base d.rows]
      exact replayAll_shows (waiting_within confirmed h.1) _ _
    · rw [h.undone]
      exact replayAll_shows (waiting_within confirmed h.1) _ _

theorem Shows.wrote {base : Db} {d d' : Device} {client id : Nat} {body : Db} (h : Shows S base d)
    (wrote : d.wrote S client id body = some d') : Shows S base d' := by
  unfold Device.wrote at wrote
  simp only at wrote
  split at wrote
  · cases wrote; exact h
  · obtain ⟨after, done, eq⟩ := Option.map_eq_some_iff.1 wrote
    subst eq
    refine ⟨fun p m => ?_, ?_⟩
    · rcases List.mem_append.1 m with m | m
      · exact h.1 p m
      · cases List.mem_singleton.1 m; exact changes_within _ _
    · rw [replayAll_append, h.2]
      simp only [replayAll, replay, done]

/-- Rule 4: the pending writes given up, a device shows just the cloud's rows, and asks for them again. -/
theorem discards {base : Db} {d : Device} (h : Shows S base d) : d.discard = ⟨base, [], true⟩ := by
  simp [Device.discard, h.undone]

/-- Rule 4: whatever became of the rows, no pending write stays, and the device asks for every row. -/
theorem discards_all (d : Device) : d.discard.pending = [] ∧ d.discard.asks = true := ⟨rfl, rfl⟩

/-- Rule 1: a device shows the cloud's rows with its pending writes done on them in order. -/
theorem shows {base : Db} {d : Device} (h : Reached S base d) : Shows S base d := by
  induction h with
  | start => exact ⟨by simp, rfl⟩
  | wrote _ _ _ _ wrote ih => exact ih.wrote wrote
  | landed chunked ops confirmed _ ih => exact ih.landed chunked ops confirmed
  | opened _ ih => exact ih.landed true [] _
  | discarded _ ih => rw [discards ih]; exact ⟨by simp, rfl⟩

/-- Rule 1: with nothing pending, a device shows just the cloud's rows. -/
theorem settles {base : Db} {d : Device} (h : Shows S base d) (none_ : d.pending = []) : d.rows = base := by
  have := h.2
  rw [none_] at this
  exact (congrArg Prod.fst this).symm

/-- Rule 1: devices with the same rows of the cloud and the same writes show the same, however they came to them. -/
theorem alike {base : Db} {d d' : Device} (h : Shows S base d) (h' : Shows S base d')
    (same : d.pending.map (·.what) = d'.pending.map (·.what)) : d.rows = d'.rows := by
  have := replayAll_congr (S := S) (db := base) same
  rw [h.2, h'.2] at this
  exact congrArg Prod.fst this

/-- Rule 2: landing leaves pending just the writes not confirmed, as they were and in order, or, not taken, all. -/
theorem kept (d : Device) (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) :
    (d.land S chunked ops confirmed).pending.map (·.what) =
    (d.pending.map (·.what)).filter fun w => decide (confirmed w.1 < w.2.1) || (d.take S chunked ops confirmed).isNone := by
  unfold Device.land
  cases taken : d.take S chunked ops confirmed with
  | none => exact (List.filter_eq_self.2 fun _ _ => by simp).symm
  | some d' =>
    simp only [Option.getD_some, Option.isNone_some, Bool.or_false]
    unfold Device.take at taken
    split at taken
    · rename_i still
      simp only [Bool.and_eq_true] at still
      cases taken
      refine (List.filter_eq_self.2 fun w m => ?_).symm
      obtain ⟨p, is, eq⟩ := List.mem_map.1 m
      subst eq
      exact List.all_eq_true.1 still.2 p is
    · obtain ⟨base, _, eq⟩ := Option.map_eq_some_iff.1 taken
      rw [← eq]
      simp only [replayAll_what, waiting, List.filter_map]
      rfl

/-- Rule 2: a write of the app is added last to those pending, unless it changed nothing. -/
theorem writes_kept {d d' : Device} {client id : Nat} {body : Db} (wrote : d.wrote S client id body = some d') :
    d'.pending.map (·.what) = d.pending.map (·.what) ++
      if (changes S d.rows body).isEmpty then [] else [(client, id, changes S d.rows body)] := by
  unfold Device.wrote at wrote
  simp only at wrote
  split at wrote
  · rename_i nothing; cases wrote; simp [nothing]
  · rename_i some_
    obtain ⟨_, _, eq⟩ := Option.map_eq_some_iff.1 wrote
    rw [← eq]
    simp [Pending.what, some_]

/-- Rule 3: what is not taken leaves the rows and the pending writes as they were, and has the device ask for every row. -/
theorem asks {d : Device} {chunked : Bool} {ops : List Op} {confirmed : Nat → Nat} (not : d.take S chunked ops confirmed = none) :
    d.land S chunked ops confirmed = { d with asks := true } := by simp [Device.land, not]

/-- Rule 3: every row landing from the cloud leaves a device right, whatever had become of its rows and records, and it asks no more. -/
theorem mends {d : Device} (within : ∀ p ∈ d.pending, Within S p.changes) {ops : List Op} (all : full ops = true) (chunked : Bool)
    (confirmed : Nat → Nat) (base : Db) :
    Shows S (ops.foldl Db.apply base) (d.land S chunked ops confirmed) ∧ (d.land S chunked ops confirmed).asks = false := by
  have some_ : ops.isEmpty = false := by cases ops <;> simp [full] at all ⊢
  unfold Device.land Device.take
  simp only [some_, Bool.false_and, Bool.false_eq_true, ite_false, all, ite_true, Option.map_some, Option.getD_some]
  rw [cleared all base d.rows]
  exact ⟨replayAll_shows (waiting_within confirmed within) _ _, by simp⟩

end Rebase
