import Spec.Runs

/-!
# The rules of joining pushed writes, as theorems

1. A run leaves the same rows as its writes one by one, whatever the database held (`same`).
2. It writes every row that ends other than it was, so devices hear of it (`heard`), and no row its writes would not, but one put without
   any column besides its key (`no_more`); each once (`each_once`), at most `room` (`bounded`). A row its writes change and change back
   it does not write.
3. It joins only writes of one client whose ids follow each other without a gap, from the first pushed, so confirming the last confirms
   just them (`consecutive`).

Taken as given: the database takes the rows, or the cloud runs the writes one by one. A run is judged by the rows it ends with, so it can
be taken whole where one of its writes alone would be refused, as a child written before its parent.
-/

namespace Runs

variable {fresh : Nat → Nat} {room : Nat}

theorem over_merge (values : Nat → Nat) (row later : List (Nat × Nat)) : over values (merge row later) = over (over values row) later := by
  funext c
  have : given (merge row later) c = (given later c).or (given row c) := by
    simp only [given, merge, List.find?_append]
    cases found : later.find? (·.1 == c) with
    | some x => simp
    | none =>
      simp only [Option.none_or, Option.map_none]
      congr 1
      rw [List.find?_filter]
      congr 1
      funext x
      by_cases e : x.1 = c
      · subst e; simp [found]
      · simp [e]
  simp only [over, this]
  cases given later c <;> simp

/-- A later change that gives every column of an earlier one leaves nothing of it. -/
theorem merge_covered {row later : List (Nat × Nat)} (h : ∀ c ∈ row.map (·.1), (given later c).isSome) : merge row later = later := by
  have : (row.filter fun (c, _) => (given later c).isNone) = [] := by
    refine List.filter_eq_nil_iff.2 fun x m => ?_
    have := h x.1 (List.mem_map_of_mem m)
    simp only [Option.isNone_iff_eq_none]
    intro e; simp [e] at this
  simp [merge, this]

/-- What is true of a row of a run: its patched columns are all it gives until a write puts it. -/
def Row.Right (r : Row) : Prop := r.change.put = false → ∀ c ∈ r.change.row.map (·.1), c ∈ r.patched

theorem Row.join_right {known : Option Row} {c : Change} {r : Row} (h : Row.join known c = some r) (right : ∀ k ∈ known, k.Right)
    (key : ∀ k ∈ known, k.change.key = c.key) :
    r.Right ∧ r.change.key = c.key ∧ (∀ x ∈ r.change.row, x ∈ c.row ∨ ∃ k ∈ known, x ∈ k.change.row) ∧ (∀ v, r.change.on fresh v = c.on fresh ((known.elim v fun k => k.change.on fresh v))) ∧
    r.change.put = (c.put || known.any (·.change.put)) := by
  cases known with
  | none =>
    simp only [Row.join, Option.some.injEq] at h
    subst h
    exact ⟨fun no => by simp_all, rfl, fun _ m => .inl m, fun _ => rfl, by simp⟩
  | some k =>
    have right := right k rfl
    simp only [Row.join] at h
    split at h
    · cases h
    rename_i joins
    cases h
    refine ⟨fun no => ?_, rfl, fun x m => ?_, fun v => ?_, by simp⟩
    · simp only [Bool.or_eq_false_iff] at no
      intro column m
      simp only [no, Bool.or_self, Bool.false_eq_true, ite_false, List.mem_append]
      simp only [merge, List.map_append, List.mem_append] at m
      rcases m with m | m
      · exact .inr m
      · obtain ⟨x, m, e⟩ := List.mem_map.1 m
        exact .inl (right no.2 column (e ▸ List.mem_map_of_mem (List.mem_filter.1 m).1))
    · rcases List.mem_append.1 m with m | m
      · exact .inl m
      · exact .inr ⟨k, rfl, (List.mem_filter.1 m).1⟩
    · simp only [Option.elim, Change.on]
      cases later : c.put <;> cases earlier : k.change.put
      · simp [over_merge, Function.comp_def]
      · simp [over_merge]
      · simp only [later, Bool.true_and, List.any_eq_true, not_exists, not_and, Option.isNone_iff_eq_none] at joins
        have covered : ∀ column ∈ k.change.row.map (·.1), (given c.row column).isSome = true := fun column m =>
          Option.isSome_iff_ne_none.2 (joins column (right earlier column m))
        have all : ∀ values, over (over values k.change.row) c.row = over values c.row := fun values => by
          rw [← over_merge, merge_covered covered]
        cases v <;> simp [merge_covered covered, all]
      · simp [over_merge]

theorem write_at (db : Db) (c : Change) (k : Nat) : db.write fresh c k = if k = c.key then c.on fresh (db k) else db k := rfl

/-- What changes of different rows make of a row: what its own one does, if any. -/
theorem writes_at : ∀ {cs : List Change} (db : Db) (k : Nat), (cs.map (·.key)).Nodup →
    cs.foldl (Db.write fresh) db k = (cs.find? (·.key == k)).elim (db k) fun c => c.on fresh (db k)
  | [], _, _, _ => rfl
  | c :: cs, db, k, once => by
    have ⟨new, once⟩ := List.nodup_cons.1 once
    rw [List.foldl_cons, writes_at _ k once, write_at]
    by_cases e : k = c.key
    · subst e
      have : cs.find? (·.key == c.key) = none := List.find?_eq_none.2 fun x m same => new (List.mem_map.2 ⟨x, m, by simpa using same⟩)
      simp [this]
    · have : (c.key == k) = false := by simpa using fun h => e h.symm
      simp [e, this]

/-- A change that does not write its row leaves it as it is. -/
theorem quiet_same {c : Change} {row : Option (Nat → Nat)} (quiet : c.writes row = false) : c.on fresh row = row := by
  cases row with
  | none => simp only [Change.writes] at quiet; simp [Change.on, quiet]
  | some values =>
    have same : over values c.row = values := by
      funext column
      simp only [over, given]
      cases found : c.row.find? (·.1 == column) with
      | none => rfl
      | some x =>
        have name : x.1 = column := by simpa using List.find?_some found
        have is := List.mem_of_find?_eq_some found
        simp only [Change.writes] at quiet
        split at quiet
        · simp only [Bool.not_eq_eq_eq_not, Bool.not_false, List.isEmpty_iff] at quiet
          rw [quiet] at is; cases is
        · have := List.any_eq_false.1 quiet x is
          simpa [name] using this
    simp [Change.on, same]

/-- A row changes that end it other than it was are said to write. -/
theorem changed_wrote : ∀ {cs : List Change} {db : Db} {k : Nat}, cs.foldl (Db.write fresh) db k ≠ db k → k ∈ wrote fresh db cs
  | [], _, _, h => absurd rfl h
  | c :: cs, db, k, h => by
    simp only [wrote, List.mem_append]
    by_cases here : k = c.key ∧ c.writes (db c.key) = true
    · exact .inl (by simp [here.2, here.1])
    · refine .inr (changed_wrote ?_)
      have : db.write fresh c k = db k := by
        rw [write_at]
        split
        · rename_i e
          subst e
          exact quiet_same (by simpa using fun x => here ⟨rfl, x⟩)
        · rfl
      rwa [this]

/-- None of the changes to a row they are not said to write writes it, as it stays what it was. -/
theorem unwrote : ∀ {cs : List Change} {db : Db} {k : Nat}, k ∉ wrote fresh db cs → ∀ c ∈ cs, c.key = k → c.writes (db k) = false
  | [], _, _, _, _, m, _ => by cases m
  | c :: cs, db, k, h, x, m, e => by
    simp only [wrote, List.mem_append, not_or] at h
    have quiet : c.key = k → c.writes (db k) = false := fun e => by
      subst e
      cases w : c.writes (db c.key)
      · rfl
      · exact absurd (by simp [w]) h.1
    have same : db.write fresh c k = db k := by
      rw [write_at]
      split
      · rename_i e; exact quiet_same (quiet e.symm)
      · rfl
    rcases List.mem_cons.1 m with e' | m
    · exact e' ▸ quiet (e' ▸ e)
    · exact same ▸ unwrote h.2 x m e

/-- What is true of the rows of a run and the changes they join. -/
structure Joined (fresh : Nat → Nat) (rows : List Row) (cs : List Change) : Prop where
  right : ∀ r ∈ rows, r.Right
  once : (rows.map (·.change.key)).Nodup
  same : ∀ db k, (rows.map (·.change)).foldl (Db.write fresh) db k = cs.foldl (Db.write fresh) db k
  names : ∀ k, (∃ r ∈ rows, r.change.key = k) ↔ ∃ c ∈ cs, c.key = k
  puts : ∀ k, (∃ r ∈ rows, r.change.key = k ∧ r.change.put = true) ↔ ∃ c ∈ cs, c.key = k ∧ c.put = true
  from_ : ∀ r ∈ rows, ∀ x ∈ r.change.row, ∃ c ∈ cs, c.key = r.change.key ∧ x ∈ c.row

theorem find_change (rows : List Row) (k : Nat) :
    (rows.map (·.change)).find? (·.key == k) = (rows.find? (·.change.key == k)).map (·.change) := by
  rw [List.find?_map]; rfl

/-- Rows of different keys are told apart by them. -/
theorem only : ∀ {rows : List Row} {x y : Row}, (rows.map (·.change.key)).Nodup → x ∈ rows → y ∈ rows → x.change.key = y.change.key → x = y
  | r :: rows, x, y, once, mx, my, e => by
    have ⟨new, once⟩ := List.nodup_cons.1 once
    have new (z : Row) (is : z ∈ rows) (same : z.change.key = r.change.key) : False := new (List.mem_map.2 ⟨z, is, same⟩)
    rcases List.mem_cons.1 mx with ex | ix <;> rcases List.mem_cons.1 my with ey | iy
    · rw [ex, ey]
    · exact (new y iy (by rw [← e, ex])).elim
    · exact (new x ix (by rw [e, ey])).elim
    · exact only once ix iy e

theorem Joined.one {rows rows' : List Row} {cs : List Change} {c : Change} (h : Joined fresh rows cs) (step : joinOne rows c = some rows') :
    Joined fresh rows' (cs ++ [c]) := by
  obtain ⟨r, joined, eq⟩ := Option.map_eq_some_iff.1 step
  subst eq
  have found : ∀ k ∈ rows.find? (·.change.key == c.key), k ∈ rows ∧ k.change.key = c.key := fun k m =>
    ⟨List.mem_of_find?_eq_some m, by simpa using List.find?_some m⟩
  obtain ⟨right, key, came, on, put⟩ := Row.join_right (fresh := fresh) joined (fun k m => h.right k (found k m).1) fun k m => (found k m).2
  have others : ∀ x, x ∈ rows.filter (·.change.key != c.key) ↔ x ∈ rows ∧ x.change.key ≠ c.key := fun x => by simp
  have once : ((rows.filter (·.change.key != c.key) ++ [r]).map (·.change.key)).Nodup := by
    rw [List.map_append, List.nodup_append]
    refine ⟨h.once.sublist (List.filter_sublist.map _), by simp, fun a m b m' e => ?_⟩
    obtain ⟨x, is, same⟩ := List.mem_map.1 m
    simp only [List.map_cons, List.map_nil, List.mem_singleton] at m'
    exact ((others x).1 is).2 (by rw [same, e, m', key])
  have oncec : ∀ {l : List Row}, (l.map (·.change.key)).Nodup → ((l.map (·.change)).map (·.key)).Nodup := fun h => by
    simpa [List.map_map, Function.comp_def] using h
  refine ⟨fun x m => ?_, once, fun db k => ?_, fun k => ?_, fun k => ?_, fun x m e given_ => ?_⟩
  · rcases List.mem_append.1 m with m | m
    · exact h.right x ((others x).1 m).1
    · cases List.mem_singleton.1 m; exact right
  · rw [writes_at db k (oncec once), find_change, List.foldl_append, List.foldl_cons, List.foldl_nil, write_at, ← h.same,
      writes_at db k (oncec h.once), find_change, List.find?_append]
    by_cases e : k = c.key
    · subst e
      have : (rows.filter (·.change.key != c.key)).find? (·.change.key == c.key) = none :=
        List.find?_eq_none.2 fun x m same => ((others x).1 m).2 (by simpa using same)
      rw [this]
      simp only [Option.none_or, List.find?_cons, key, beq_self_eq_true, Option.map_some, Option.elim, ite_true, on]
      cases rows.find? (·.change.key == c.key) <;> rfl
    · have last : [r].find? (·.change.key == k) = none := by simp [key]; exact fun h => e h.symm
      have : (rows.filter (·.change.key != c.key)).find? (·.change.key == k) = rows.find? (·.change.key == k) := by
        rw [List.find?_filter]
        congr 1
        funext x
        by_cases s : x.change.key = k
        · simp [s, e]
        · simp [s]
      simp [last, this, e]
  · have := h.names k
    constructor
    · rintro ⟨x, m, e⟩
      rcases List.mem_append.1 m with m | m
      · obtain ⟨y, m, e⟩ := this.1 ⟨x, ((others x).1 m).1, e⟩
        exact ⟨y, by simp [m], e⟩
      · cases List.mem_singleton.1 m; exact ⟨c, by simp, key ▸ e⟩
    · rintro ⟨y, m, e⟩
      by_cases s : k = c.key
      · exact ⟨r, by simp, by rw [key, s]⟩
      · rcases List.mem_append.1 m with m | m
        · obtain ⟨x, m, e⟩ := this.2 ⟨y, m, e⟩
          exact ⟨x, List.mem_append_left _ ((others x).2 ⟨m, fun t => s (by rw [← e, t])⟩), e⟩
        · cases List.mem_singleton.1 m; exact absurd e.symm s
  · have := h.puts k
    constructor
    · rintro ⟨x, m, e, p⟩
      rcases List.mem_append.1 m with m | m
      · obtain ⟨y, m, e⟩ := this.1 ⟨x, ((others x).1 m).1, e, p⟩
        exact ⟨y, by simp [m], e⟩
      · cases List.mem_singleton.1 m
        rw [put, Bool.or_eq_true] at p
        rcases p with p | p
        · exact ⟨c, by simp, key ▸ e, p⟩
        · cases known : rows.find? (·.change.key == c.key) with
          | none => simp [known] at p
          | some y =>
            have := found y known
            obtain ⟨z, m, e'⟩ := (h.puts k).1 ⟨y, this.1, by rw [this.2, ← key, e], by simpa [known] using p⟩
            exact ⟨z, by simp [m], e'⟩
    · rintro ⟨y, m, e, p⟩
      rcases List.mem_append.1 m with m | m
      · obtain ⟨x, m, e, p⟩ := this.2 ⟨y, m, e, p⟩
        by_cases s : x.change.key = c.key
        · refine ⟨r, by simp, by rw [key, ← s, e], ?_⟩
          have : rows.find? (·.change.key == c.key) = some x := by
            rcases f : rows.find? (·.change.key == c.key) with _ | y
            · exact absurd (List.find?_eq_none.1 f x m) (by simp [s])
            · have ⟨m', k'⟩ := found y f
              rw [f, only h.once m' m (by rw [k', s])]
          rw [put, this]; simp [p]
        · exact ⟨x, List.mem_append_left _ ((others x).2 ⟨m, s⟩), e, p⟩
      · cases List.mem_singleton.1 m
        exact ⟨r, by simp, by rw [key, e], by rw [put, p]; rfl⟩
  · rcases List.mem_append.1 m with m | m
    · obtain ⟨y, m, e⟩ := h.from_ x ((others x).1 m).1 e given_
      exact ⟨y, by simp [m], e⟩
    · cases List.mem_singleton.1 m
      rcases came e given_ with m | ⟨y, is, m⟩
      · exact ⟨c, by simp, key.symm, m⟩
      · obtain ⟨z, m, e, i⟩ := h.from_ y (found y is).1 e m
        exact ⟨z, by simp [m], by rw [e, (found y is).2, key], i⟩

theorem Joined.write : ∀ {cs before : List Change} {rows rows' : List Row}, Joined fresh rows before → cs.foldlM joinOne rows = some rows' →
    Joined fresh rows' (before ++ cs)
  | [], _, _, _, h, step => by simp at step; subst step; simpa using h
  | c :: cs, before, rows, rows', h, step => by
    simp only [List.foldlM_cons, Option.bind_eq_bind, Option.bind_eq_some_iff] at step
    obtain ⟨mid, one, rest⟩ := step
    simpa using (h.one one).write rest

/-- The changes of writes, first to last. -/
def changesOf (ws : List Write) : List Change := ws.flatMap (·.changes.getD [])

theorem joinAll_right {client : Nat} : ∀ {ws : List Write} {id : Nat} {rows : List Row} {before : List Change}, Joined fresh rows before →
    rows.length ≤ room →
    Joined fresh (joinAll room client id rows ws).1 (before ++ changesOf (ws.take (joinAll room client id rows ws).2)) ∧
    (joinAll room client id rows ws).1.length ≤ room ∧ (joinAll room client id rows ws).2 ≤ ws.length ∧
    ∀ i w, i < (joinAll room client id rows ws).2 → ws[i]? = some w → w.client = client ∧ w.id = id + i ∧ w.changes.isSome
  | [], _, _, _, h, fits => by simpa [joinAll, changesOf] using ⟨h, fits⟩
  | w :: ws, id, rows, before, h, fits => by
    have stay : Joined fresh rows (before ++ changesOf ((w :: ws).take 0)) := by simpa [changesOf] using h
    unfold joinAll
    split
    · rename_i mine
      split
      · rename_i rows' eq
        obtain ⟨cs, changes, joined⟩ := Option.bind_eq_some_iff.1 eq
        obtain ⟨joined, fits'⟩ := Option.filter_eq_some_iff.1 joined
        obtain ⟨all, fits, many, each⟩ := joinAll_right (client := client) (ws := ws) (id := id + 1) (h.write joined) (by simpa using fits')
        refine ⟨by simpa [changesOf, changes] using all, fits, by simpa using many, fun i x low at_ => ?_⟩
        cases i with
        | zero => simp at at_; subst at_; exact ⟨mine.1, mine.2, by simp [changes]⟩
        | succ i =>
          obtain ⟨a, b, c⟩ := each i x (by simpa using low) (by simpa using at_)
          exact ⟨a, by omega, c⟩
      · exact ⟨stay, fits, by simp, fun _ _ no => by simp at no⟩
    · exact ⟨stay, fits, by simp, fun _ _ no => by simp at no⟩

theorem run_right {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) :
    ∃ w rows, ws.head? = some w ∧ cs = rows.map (·.change) ∧ 2 ≤ n ∧ Joined fresh rows (changesOf (ws.take n)) ∧ rows.length ≤ room ∧
    n ≤ ws.length ∧ ∀ i x, i < n → ws[i]? = some x → x.client = w.client ∧ x.id = w.id + i ∧ x.changes.isSome := by
  cases ws with
  | nil => cases h
  | cons w ws =>
    have := joinAll_right (fresh := fresh) (room := room) (client := w.client) (ws := w :: ws) (id := w.id) (rows := []) (before := [])
      ⟨by simp, by simp, by simp, by simp, by simp, by simp⟩ (Nat.zero_le _)
    simp only [run] at h
    generalize joinAll room w.client w.id [] (w :: ws) = result at this h
    obtain ⟨rows, m⟩ := result
    simp only at this h
    split at h
    · cases h
    · cases h
      exact ⟨w, rows, rfl, rfl, by omega, by simpa using this⟩

/-- Rule 1: a run leaves the same rows as its writes one by one. -/
theorem same {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) (db : Db) :
    cs.foldl (Db.write fresh) db = (changesOf (ws.take n)).foldl (Db.write fresh) db := by
  obtain ⟨_, rows, _, eq, _, joined, _⟩ := run_right (fresh := fresh) h
  subst eq
  exact funext (joined.same db)

/-- Rule 2: a run writes every row that ends other than it was, here as its writes one by one end it. -/
theorem heard {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) (db : Db) (k : Nat)
    (changed : (changesOf (ws.take n)).foldl (Db.write fresh) db k ≠ db k) : k ∈ wrote fresh db cs :=
  changed_wrote (by rwa [same h db])

/-- Rule 2: a run writes no row its writes would not one by one, each put giving some column besides the key. -/
theorem no_more {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) (db : Db) (k : Nat)
    (gives : ∀ c ∈ changesOf (ws.take n), c.put = true → c.row ≠ []) (writes : k ∈ wrote fresh db cs) :
    k ∈ wrote fresh db (changesOf (ws.take n)) := by
  obtain ⟨_, rows, _, eq, _, joined, _⟩ := run_right (fresh := fresh) h
  subst eq
  refine Classical.byContradiction fun out => ?_
  have quiet := unwrote out
  have no_put : ∀ c ∈ changesOf (ws.take n), c.key = k → c.put = false := fun c m e => by
    have := quiet c m e
    cases put : c.put with
    | false => rfl
    | true =>
      have := gives c m put
      cases row : db k <;> simp_all [Change.writes]
  -- So the run's own change of the row is a patch of values the row holds
  have silent : ∀ c ∈ rows.map (·.change), c.key = k → c.writes (db k) = false := fun c m e => by
    obtain ⟨r, is, eq⟩ := List.mem_map.1 m
    subst eq
    have patch : r.change.put = false := by
      cases put : r.change.put with
      | false => rfl
      | true =>
        obtain ⟨c, m, e, p⟩ := (joined.puts k).1 ⟨r, is, e, put⟩
        simp [no_put c m e] at p
    cases row : db k with
    | none => simp [Change.writes, patch]
    | some values =>
      simp only [Change.writes, patch, Bool.false_eq_true, ite_false]
      refine List.any_eq_false.2 fun x m => ?_
      obtain ⟨c, m, e', i⟩ := joined.from_ r is x m
      have := quiet c m (e'.trans e)
      simp only [row, Change.writes, no_put c m (e'.trans e), Bool.false_eq_true, ite_false] at this
      exact List.any_eq_false.1 this x i
  have none_ : ∀ {cs : List Change} {db : Db}, (∀ c ∈ cs, c.key = k → c.writes (db k) = false) → k ∉ wrote fresh db cs := by
    intro cs
    induction cs with
    | nil => intro _ _ m; cases m
    | cons c cs ih =>
      intro db all m
      simp only [wrote, List.mem_append] at m
      have stays : db.write fresh c k = db k := by
        rw [write_at]
        split
        · rename_i e; exact quiet_same (all c List.mem_cons_self e.symm)
        · rfl
      rcases m with m | m
      · split at m
        · rename_i w
          have e := List.mem_singleton.1 m
          subst e
          simp [all c List.mem_cons_self rfl] at w
        · cases m
      · exact ih (fun x m e => stays ▸ all x (List.mem_cons_of_mem _ m) e) m
  exact none_ silent writes

/-- Rule 2: a run names each row once. -/
theorem each_once {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) : (cs.map (·.key)).Nodup := by
  obtain ⟨_, rows, _, eq, _, joined, _⟩ := run_right (fresh := fun _ => 0) h
  subst eq
  simpa [List.map_map, Function.comp_def] using joined.once

/-- Rule 2: a run changes no more rows than it may. -/
theorem bounded {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) : cs.length ≤ room := by
  obtain ⟨_, rows, _, eq, _, _, fits, _⟩ := run_right (fresh := fun _ => 0) h
  subst eq
  simpa using fits

/-- Rule 3: the writes of a run are one client's, their ids following each other from the first pushed. -/
theorem consecutive {ws : List Write} {n : Nat} {cs : List Change} (h : run room ws = some (n, cs)) :
    ∃ w, ws.head? = some w ∧ 2 ≤ n ∧ n ≤ ws.length ∧ ∀ i x, i < n → ws[i]? = some x → x.client = w.client ∧ x.id = w.id + i := by
  obtain ⟨w, _, head, _, two, _, _, many, each⟩ := run_right (fresh := fun _ => 0) h
  exact ⟨w, head, two, many, fun i x low at_ => ⟨(each i x low at_).1, (each i x low at_).2.1⟩⟩

end Runs
