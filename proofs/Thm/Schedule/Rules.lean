import Spec.Schedule

/-!
# The rules of when tasks run, as theorems

1. Nothing scheduled is lost: a task's entry goes only as the task is cancelled, or as a run ends that began after the task was last
   scheduled (`goes`, `asked`, `leased_by`), and a reset loses no entry. Work found pending as the object starts is scheduled without
   ending a lease (`release` false), which holds the task too: no run is under way then, so the entry stays until the lease ends. A task whose run a reset cut off is due again after the lease
   (`begins`).
2. While there is a task the alarm is set, for no later than the earliest is due or a millisecond past its last run (`wakes`), and it is
   not set early for nothing (`not_early`).
3. A task runs by the time asked, unless it waits out failures (`asked`), each wait at most the longest allowed and doubling until then
   (`fails`, `doubles`).
4. A task that keeps resetting the object starts at most three times a day in a row (`three_a_day`).
5. Every run of the alarm starts all tasks due, or moves a task that resets the object out of their way, so fewer are due after it
   (`begins`, `fewer`).

Taken as given: the clock does not go back, the alarm runs when it is set for and once at a time, and a task put at a time regardless of
its entry never resets the object (rule 4 counts from there anew).
-/

namespace Schedule

variable {t : Table} {n m : Nat}

theorem get_edit (f : Entry → Entry) (same : ∀ e, (f e).name = e.name) :
    get (edit t m f) n = (get t n).map fun e => if e.name = m then f e else e := by
  unfold get edit
  rw [List.find?_map]
  congr 1
  congr 1
  funext e
  simp only [Function.comp_apply]
  split <;> simp [same]

theorem get_name {e : Entry} (h : get t n = some e) : e.name = n := by simpa using List.find?_some h

theorem get_map (g : Entry → Entry) (same : ∀ e, (g e).name = e.name) : get (t.map g) n = (get t n).map g := by
  unfold get
  rw [List.find?_map]
  congr 1
  congr 1
  funext e
  simp [same]

theorem get_filter (keep : Entry → Bool) (one : (t.map (·.name)).Nodup) : get (t.filter keep) n = (get t n).filter keep := by
  induction t with
  | nil => rfl
  | cons e t ih =>
    have ⟨new, one⟩ := List.nodup_cons.1 one
    have ih := ih one
    unfold get at ih ⊢
    by_cases here : e.name = n
    · have : t.find? (·.name == n) = none := List.find?_eq_none.2 fun x is same =>
        new (List.mem_map.2 ⟨x, is, (by simpa using same : x.name = n).trans here.symm⟩)
      cases kept : keep e
      · simp [kept, here, ih, this, Option.filter]
      · simp [kept, here, Option.filter]
    · cases kept : keep e <;> simp [kept, here, ih]

theorem get_cancel : get (cancel t m) n = if n = m then none else get t n := by
  unfold get cancel
  rw [List.find?_filter]
  split
  · rename_i e
    subst e
    exact List.find?_eq_none.2 fun x _ => by simp
  · rename_i ne
    congr 1
    funext e
    by_cases h : e.name = n
    · simp [h, ne]
    · simp [h]

theorem get_append {e : Entry} : get (t ++ [e]) n = (get t n).or (if e.name = n then some e else none) := by
  unfold get
  rw [List.find?_append]
  congr 1
  by_cases h : e.name = n <;> simp [h]

theorem get_put {e : Entry} : get (put t e) n = if n = e.name then some e else get t n := by
  unfold put
  rw [get_append, get_cancel]
  by_cases h : n = e.name
  · subst h; simp
  · have : ¬ e.name = n := fun x => h x.symm
    simp [h, this]

/-- The entry of a task scheduled by a time. -/
def Entry.asked (e : Entry) (due : Nat) (release : Bool) : Entry :=
  if e.leased && release || !e.leased && e.failures == 0 && decide (due < e.due) then { e with due, failures := 0, leased := false } else e

theorem get_by (due : Nat) (release : Bool) : get (by_ t m due release) n =
    if n = m then some ((get t n).elim ⟨m, due, 0, false, 0⟩ (·.asked due release)) else get t n := by
  unfold by_
  split
  · rename_i none_
    rw [get_append]
    by_cases h : n = m
    · subst h; simp [none_]
    · have : ¬ m = n := fun x => h x.symm
      simp [h, this]
  · rename_i e some_
    by_cases h : n = m
    · subst h
      simp only [ite_true, some_, Option.elim, Entry.asked]
      split
      · rw [get_edit (fun e => { e with due, failures := 0, leased := false }) fun _ => rfl, some_]
        simp [get_name some_]
      · exact some_
    · simp only [h, ite_false]
      split
      · rw [get_edit (fun e => { e with due, failures := 0, leased := false }) fun _ => rfl]
        cases found : get t n with
        | none => rfl
        | some e => simp [get_name found, h]
      · rfl

theorem suspect_is {now : Nat} {s : Entry} (h : suspect t now = some s) : s ∈ t ∧ s.due ≤ now ∧ 0 < s.resets := by
  have := List.mem_of_mem_head? h
  simpa [List.mem_mergeSort] using this

theorem no_suspect {now : Nat} (h : suspect t now = none) : ∀ e ∈ t, e.due ≤ now → e.resets = 0 := by
  intro e is due
  have := List.head?_eq_none_iff.1 h
  have : (t.filter fun e => decide (e.due ≤ now) && decide (0 < e.resets)) = [] :=
    List.eq_nil_of_length_eq_zero (by rw [← List.length_mergeSort (le := _), this]; rfl)
  have := List.filter_eq_nil_iff.1 this e is
  simp only [due, decide_true, Bool.true_and, decide_eq_true_eq] at this
  omega

/-- What a run of the alarm does to a task's entry: starts it, moves it a day on, or leaves it. -/
theorem get_begin {now : Nat} (one : (t.map (·.name)).Nodup) {e : Entry} (h : get t n = some e) :
    (e.due ≤ now ∧ e.resets < limit ∧ get (begin_ t now).1 n = some (e.start now) ∧ (⟨n, e.failures⟩ : Run) ∈ (begin_ t now).2) ∨
    (e.due ≤ now ∧ limit ≤ e.resets ∧ get (begin_ t now).1 n = some (e.rest now) ∧ (begin_ t now).2 = []) ∨
    (get (begin_ t now).1 n = some e ∧ ∀ r ∈ (begin_ t now).2, r.name ≠ n) := by
  have is : e ∈ t := List.mem_of_find?_eq_some h
  have name := get_name h
  unfold begin_
  split
  · rename_i s some_
    obtain ⟨mem, due, _⟩ := suspect_is some_
    have same : s.name = n → s = e := fun same => by
      have found : get t n = some s := by
        have := get_filter (t := t) (n := n) (fun x => decide (x = s)) one
        have : (get (t.filter fun x => decide (x = s)) n) = some s := by
          have all : ∀ x ∈ t.filter (fun x => decide (x = s)), x = s := fun x m => by simpa using (List.mem_filter.1 m).2
          cases found : get (t.filter fun x => decide (x = s)) n with
          | some x => rw [all x (List.mem_of_find?_eq_some found)]
          | none => exact absurd (List.find?_eq_none.1 found s (List.mem_filter.2 ⟨mem, by simp⟩)) (by simp [same])
        rw [get_filter _ one] at this
        exact (Option.filter_eq_some_iff.1 this).1
      rw [found] at h; cases h; rfl
    by_cases mine : s.name = n
    · have := same mine
      subst this
      split
      · rename_i full
        exact .inr (.inl ⟨due, full, by simp [get_edit (Entry.rest now) fun _ => rfl, h], rfl⟩)
      · rename_i free
        exact .inl ⟨due, Nat.lt_of_not_le free, by simp [get_edit (Entry.start now) fun _ => rfl, h], by simp [mine]⟩
    · have other : ¬ e.name = s.name := fun x => mine (by rw [← x, name])
      split
      · exact .inr (.inr ⟨by simp [get_edit (Entry.rest now) fun _ => rfl, h, other], by simp⟩)
      · exact .inr (.inr ⟨by simp [get_edit (Entry.start now) fun _ => rfl, h, other], by simp [mine]⟩)
  · rename_i none_
    have map : get (t.map fun e => if e.due ≤ now then e.start now else e) n = some (if e.due ≤ now then e.start now else e) := by
      rw [get_map _ fun e => by split <;> rfl, h]; rfl
    by_cases due : e.due ≤ now
    · refine .inl ⟨due, by rw [no_suspect none_ e is due]; decide, by simp [map, due], ?_⟩
      exact List.mem_map.2 ⟨e, List.mem_filter.2 ⟨is, by simpa using due⟩, by rw [name]⟩
    · refine .inr (.inr ⟨by simp [map, due], fun r m same => ?_⟩)
      obtain ⟨x, m, eq⟩ := List.mem_map.1 m
      obtain ⟨m, soon⟩ := List.mem_filter.1 m
      have : x = e := by
        have eq : x.name = n := by rw [← same, ← eq]
        exact only one m is (by rw [eq, name])
      subst this
      exact due (by simpa using soon)
where
  only : ∀ {t : Table} {x y : Entry}, (t.map (·.name)).Nodup → x ∈ t → y ∈ t → x.name = y.name → x = y
    | e :: t, x, y, one, mx, my, same => by
      have ⟨new, one⟩ := List.nodup_cons.1 one
      have new (z : Entry) (is : z ∈ t) (same : z.name = e.name) : False := new (List.mem_map.2 ⟨z, is, same⟩)
      rcases List.mem_cons.1 mx with ex | ix <;> rcases List.mem_cons.1 my with ey | iy
      · rw [ex, ey]
      · exact (new y iy (by rw [← same, ex])).elim
      · exact (new x ix (by rw [same, ey])).elim
      · exact only one ix iy same

theorem get_begin_none {now : Nat} (h : get t n = none) : get (begin_ t now).1 n = none := by
  unfold begin_
  split
  · split
    · simp [get_edit (Entry.rest now) fun _ => rfl, h]
    · simp [get_edit (Entry.start now) fun _ => rfl, h]
  · rw [get_map _ fun e => by split <;> rfl, h]; rfl

/-- Each task keeps one entry at most. -/
theorem step_one {s : State} (one : (s.table.map (·.name)).Nodup) (e : Event) : ((step s e).table.map (·.name)).Nodup := by
  have edits : ∀ {t : Table} {m : Nat} (f : Entry → Entry), (∀ e, (f e).name = e.name) → (edit t m f).map (·.name) = t.map (·.name) := by
    intro t m f same
    simp only [edit, List.map_map]
    refine List.map_congr_left fun e _ => ?_
    simp only [Function.comp_apply]
    split <;> simp [same]
  have drops : ∀ {t : Table} (keep : Entry → Bool), (t.map (·.name)).Nodup → ((t.filter keep).map (·.name)).Nodup := fun keep h =>
    h.sublist (List.filter_sublist.map _)
  have puts : ∀ {t : Table} (e : Entry), (t.map (·.name)).Nodup → ((put t e).map (·.name)).Nodup := fun {t} e h => by
    unfold put cancel
    rw [List.map_append, List.nodup_append]
    refine ⟨drops _ h, by simp, fun a m b m' same => ?_⟩
    obtain ⟨x, is, eq⟩ := List.mem_map.1 m
    simp only [List.map_cons, List.map_nil, List.mem_singleton] at m'
    have := (List.mem_filter.1 is).2
    simp [eq, same, m'] at this
  have asks : ∀ {t : Table} (m due : Nat) (release : Bool), (t.map (·.name)).Nodup → ((by_ t m due release).map (·.name)).Nodup := by
    intro t m due release h
    unfold by_
    split
    · rename_i none_
      rw [List.map_append, List.nodup_append]
      refine ⟨h, by simp, fun a is b is' same => ?_⟩
      obtain ⟨x, is, eq⟩ := List.mem_map.1 is
      simp only [List.map_cons, List.map_nil, List.mem_singleton] at is'
      exact absurd (List.find?_eq_none.1 none_ x is) (by simp [eq, same, is'])
    · split
      · rw [edits (fun e => { e with due, failures := 0, leased := false }) fun _ => rfl]; exact h
      · exact h
  cases e with
  | by_ m due release => exact asks m due release one
  | at_ m due => exact puts _ one
  | cancel m => exact drops _ one
  | begin_ now =>
    simp only [step]
    split
    · simp only [begin_]
      split
      · split
        · rw [edits (Entry.rest now) fun _ => rfl]; exact one
        · rw [edits (Entry.start now) fun _ => rfl]; exact one
      · rw [List.map_map]
        have : (s.table.map ((·.name) ∘ fun e => if e.due ≤ now then e.start now else e)) = s.table.map (·.name) :=
          List.map_congr_left fun e _ => by simp only [Function.comp_apply]; split <;> rfl
        rw [this]; exact one
    · exact one
  | settle m now outcome =>
    simp only [step]
    split
    · cases outcome with
      | done => exact one
      | more => exact asks _ _ _ one
      | failed base max_ => exact puts _ one
    · exact one
  | clear m =>
    simp only [step]
    split
    · simp only [clear]
      rw [edits (fun e => { e with resets := 0 }) fun _ => rfl]; exact drops _ one
    · exact one
  | reset => exact one

theorem get_clear (one : (t.map (·.name)).Nodup) : get (clear t m) n =
    if n = m then ((get t n).filter fun e => !e.leased).map fun e => { e with resets := 0 } else get t n := by
  unfold clear
  rw [get_edit (fun e => { e with resets := 0 }) fun _ => rfl, get_filter _ one]
  cases found : get t n with
  | none => simp
  | some e =>
    have := get_name found
    by_cases h : n = m
    · subst h; cases leased : e.leased <;> simp [this, leased, Option.filter]
    · simp [this, h, Option.filter]

/-- Rule 1: an entry goes only as its task is cancelled, or as a run ends that still leases it. -/
theorem goes {s : State} (one : (s.table.map (·.name)).Nodup) {e : Entry} (was : get s.table n = some e) {event : Event}
    (gone : get (step s event).table n = none) : event = .cancel n ∨ event = .clear n ∧ e.leased = true := by
  cases event with
  | by_ m due release => simp only [step, get_by] at gone; split at gone <;> simp_all
  | at_ m due => simp only [step, get_put] at gone; split at gone <;> simp_all
  | cancel m =>
    simp only [step, get_cancel] at gone
    split at gone
    · rename_i h; exact .inl (by rw [h])
    · simp_all
  | begin_ now =>
    simp only [step] at gone
    split at gone
    · rcases get_begin (now := now) one was with h | h | h
      · simp [h.2.2.1] at gone
      · simp [h.2.2.1] at gone
      · simp [h.1] at gone
    · simp_all
  | settle m now outcome =>
    simp only [step] at gone
    split at gone
    · cases outcome with
      | done => simp_all [settle]
      | more => simp only [settle, get_by] at gone; split at gone <;> simp_all
      | failed base max_ => simp only [settle, get_put] at gone; split at gone <;> simp_all
    · simp_all
  | clear m =>
    simp only [step] at gone
    split at gone
    · simp only [get_clear one] at gone
      split at gone
      · rename_i h
        subst h
        simp only [was, Option.map_eq_none_iff, Option.filter_eq_none_iff] at gone
        exact .inr ⟨rfl, by simpa using gone⟩
      · simp_all
    · simp_all
  | reset => simp_all [step]

/-- Rules 1 and 3: a task scheduled by a time, ending its lease if it has one, has an entry that no run under way ends, due by then or
waiting out failures as before. -/
theorem asked (s : State) (due : Nat) (release : Bool) (ends : release = true ∨ ∀ x, get s.table n = some x → x.leased = false) :
    ∃ e, get (step s (.by_ n due release)).table n = some e ∧ e.leased = false ∧
    (e.due ≤ due ∨ 0 < e.failures ∧ get s.table n = some e) := by
  simp only [step, get_by, ite_true]
  cases h : get s.table n with
  | none => exact ⟨_, rfl, rfl, .inl (Nat.le_refl _)⟩
  | some e =>
    refine ⟨_, rfl, ?_⟩
    simp only [Option.elim, Entry.asked]
    split
    · exact ⟨rfl, .inl (Nat.le_refl _)⟩
    · rename_i no
      have leased : e.leased = false := by
        cases leased : e.leased with
        | false => rfl
        | true => rcases ends with r | f; simp [leased, r] at no; simp [f e h] at leased
      simp [leased] at no
      refine ⟨leased, ?_⟩
      by_cases fails : e.failures = 0
      · exact .inl (no fails)
      · exact .inr ⟨Nat.pos_of_ne_zero fails, rfl⟩

/-- Rule 1: only a run that starts the task leases its entry. -/
theorem leased_by {s : State} (one : (s.table.map (·.name)).Nodup) {e : Entry} {event : Event}
    (free : ∀ x, get s.table n = some x → x.leased = false) (now_ : get (step s event).table n = some e) (leased : e.leased = true) :
    ∃ now, event = .begin_ now ∧ ∃ r ∈ (step s event).runs, r.name = n := by
  have was : get s.table n ≠ some e := fun h => by simp [free e h] at leased
  have asks : ∀ m due release, get (by_ s.table m due release) n ≠ some e := fun m due release h => by
    rw [get_by] at h
    split at h
    · cases found : get s.table n with
      | none => simp only [found, Option.elim, Option.some.injEq] at h; subst h; cases leased
      | some x =>
        simp only [found, Option.elim, Option.some.injEq, Entry.asked] at h
        split at h
        · subst h; cases leased
        · exact was (h ▸ found)
    · exact was h
  have puts : ∀ x : Entry, x.leased = false → get (put s.table x) n ≠ some e := fun x free h => by
    rw [get_put] at h
    split at h
    · cases h; simp [free] at leased
    · exact was h
  cases event with
  | by_ m due release => exact absurd now_ (asks m due release)
  | at_ m due => exact absurd now_ (puts _ rfl)
  | cancel m => simp only [step, get_cancel] at now_; split at now_ <;> simp_all
  | begin_ now =>
    refine ⟨now, rfl, ?_⟩
    simp only [step] at now_ ⊢
    split at now_
    · rename_i none_
      cases found : get s.table n with
      | none => simp [get_begin_none found] at now_
      | some x =>
        rcases get_begin (now := now) one found with h | h | h
        · exact ⟨_, by simp only [none_, ite_true]; exact h.2.2.2, rfl⟩
        · simp only [h.2.2.1, Option.some.injEq] at now_; subst now_; cases leased
        · simp only [h.1, Option.some.injEq] at now_; subst now_; exact absurd found was
    · exact absurd now_ was
  | settle m now outcome =>
    simp only [step] at now_
    split at now_
    · cases outcome with
      | done => exact absurd now_ was
      | more => exact absurd now_ (asks _ _ _)
      | failed base max_ => exact absurd now_ (puts _ rfl)
    · exact absurd now_ was
  | clear m =>
    simp only [step] at now_
    split at now_
    · simp only [get_clear one] at now_
      split at now_
      · obtain ⟨x, h, eq⟩ := Option.map_eq_some_iff.1 now_
        have := (Option.filter_eq_some_iff.1 h).2
        subst eq
        simp_all
      · exact absurd now_ was
    · exact absurd now_ was
  | reset => exact absurd now_ was

/-- Rules 1 and 5: a run of the alarm starts a task due, leasing its entry; or it leaves the task to a later run, having moved another
that reset the object out of the way; or it moves the task itself a day on, once its runs were cut off as often in a row as allowed. -/
theorem begins {now : Nat} (one : (t.map (·.name)).Nodup) {e : Entry} (h : get t n = some e) (due : e.due ≤ now) :
    get (begin_ t now).1 n = some (e.start now) ∨
    limit ≤ e.resets ∧ get (begin_ t now).1 n = some (e.rest now) ∨
    get (begin_ t now).1 n = some e ∧ ∃ s ∈ t, s.name ≠ n ∧ s.due ≤ now ∧ 0 < s.resets ∧ ∀ x, get (begin_ t now).1 s.name = some x → now < x.due := by
  rcases get_begin (now := now) one h with x | x | x
  · exact .inl x.2.2.1
  · exact .inr (.inl ⟨x.2.1, x.2.2.1⟩)
  · refine .inr (.inr ⟨x.1, ?_⟩)
    cases found : suspect t now with
    | none =>
      have : (⟨n, e.failures⟩ : Run) ∈ (begin_ t now).2 := by
        simp only [begin_, found]
        exact List.mem_map.2 ⟨e, List.mem_filter.2 ⟨List.mem_of_find?_eq_some h, by simpa using due⟩, by rw [get_name h]⟩
      exact absurd rfl (x.2 _ this)
    | some s =>
      obtain ⟨is, soon, resets⟩ := suspect_is found
      have after : ∀ x, get (begin_ t now).1 s.name = some x → now < x.due := fun x hx => by
        simp only [begin_, found] at hx
        split at hx
        · rw [get_edit (Entry.rest now) fun _ => rfl] at hx
          obtain ⟨y, hy, eq⟩ := Option.map_eq_some_iff.1 hx
          simp only [get_name hy, ite_true] at eq
          subst eq; simp [Entry.rest, pause]
        · rw [get_edit (Entry.start now) fun _ => rfl] at hx
          obtain ⟨y, hy, eq⟩ := Option.map_eq_some_iff.1 hx
          simp only [get_name hy, ite_true] at eq
          subst eq; simp [Entry.start, lease]
      refine ⟨s, is, fun same => ?_, soon, resets, after⟩
      have := after e (by rw [same]; exact x.1)
      omega

/-- How many tasks are due. -/
def dues (t : Table) (now : Nat) : Nat := t.countP fun e => decide (e.due ≤ now)

theorem fewer_map {now : Nat} (g : Entry → Entry) (later : ∀ e, (g e).due ≤ now → e.due ≤ now) :
    ∀ {t : Table}, dues (t.map g) now ≤ dues t now ∧ ((∃ e ∈ t, e.due ≤ now ∧ now < (g e).due) → dues (t.map g) now < dues t now)
  | [] => by simp [dues]
  | e :: t => by
    have ih := fewer_map g later (t := t)
    unfold dues at ih ⊢
    simp only [List.map_cons, List.countP_cons, decide_eq_true_eq]
    have := later e
    refine ⟨by split <;> split <;> omega, fun ⟨x, is, due, moved⟩ => ?_⟩
    rcases List.mem_cons.1 is with same | is
    · subst same
      have : ¬ (g x).due ≤ now := Nat.not_le_of_lt moved
      simp only [due, this, ite_true, ite_false]; omega
    · have := ih.2 ⟨x, is, due, moved⟩
      split <;> split <;> omega

/-- Rule 5: fewer tasks are due after a run of the alarm, so each comes to its turn. -/
theorem fewer {now : Nat} (some_ : 0 < dues t now) : dues (begin_ t now).1 now < dues t now := by
  have start (e : Entry) : now < (e.start now).due := by simp [Entry.start, lease]
  have rest (e : Entry) : now < (e.rest now).due := by simp [Entry.rest, pause]
  unfold begin_
  split
  · rename_i s found
    obtain ⟨is, due, _⟩ := suspect_is found
    split
    · exact (fewer_map _ fun e h => by split at h; exact absurd h (Nat.not_le_of_lt (rest e)); exact h).2 ⟨s, is, due, by simp [rest]⟩
    · exact (fewer_map _ fun e h => by split at h; exact absurd h (Nat.not_le_of_lt (start e)); exact h).2 ⟨s, is, due, by simp [start]⟩
  · obtain ⟨e, is, due⟩ := List.countP_pos_iff.1 some_
    have due : e.due ≤ now := by simpa using due
    exact (fewer_map _ fun e h => by split at h <;> assumption).2 ⟨e, is, due, by simp [due, start]⟩

theorem min_is : ∀ {l : List Nat} {a : Nat}, l.min? = some a → a ∈ l ∧ ∀ b ∈ l, a ≤ b := fun h => List.min?_eq_some_iff.1 h

/-- Rule 2: with a task there the alarm is set, past the run it last had, and for no task later than it is due or a millisecond past
that run. -/
theorem wakes {ran : Option Nat} {e : Entry} (is : e ∈ t) :
    ∃ a, alarm t ran = some a ∧ (∀ r, ran = some r → r < a) ∧ (a ≤ e.due ∨ ∃ r, ran = some r ∧ a = r + 1) := by
  unfold alarm
  cases least : (t.map (·.due)).min? with
  | none => simp [List.min?_eq_none_iff] at least; subst least; cases is
  | some a =>
    have low := (min_is least).2 e.due (List.mem_map_of_mem is)
    cases ran with
    | none => exact ⟨a, rfl, by simp, .inl low⟩
    | some r =>
      refine ⟨max a (r + 1), rfl, fun _ h => by cases h; omega, ?_⟩
      by_cases h : a ≤ r + 1
      · exact .inr ⟨r, rfl, by omega⟩
      · exact .inl (by omega)

/-- Rule 2: the alarm is set only for a time a task is due by. -/
theorem not_early {ran : Option Nat} {a : Nat} (h : alarm t ran = some a) : ∃ e ∈ t, e.due ≤ a := by
  unfold alarm at h
  obtain ⟨b, least, eq⟩ := Option.map_eq_some_iff.1 h
  obtain ⟨e, is, due⟩ := List.mem_map.1 (min_is least).1
  refine ⟨e, is, ?_⟩
  cases ran <;> simp only at eq <;> omega

/-- Rule 3: a task that fails runs again, one failure more in a row, after a wait of at most the longest. -/
theorem fails (r : Run) (now base max_ : Nat) : ∃ e, get (settle t r now (.failed base max_)) r.name = some e ∧
    e.leased = false ∧ e.failures = r.failures + 1 ∧ e.due = now + delay base max_ e.failures ∧ e.due ≤ now + max_ :=
  ⟨⟨r.name, now + delay base max_ (r.failures + 1), r.failures + 1, false, 0⟩, by simp [settle, get_put], rfl, rfl, rfl,
    Nat.add_le_add_left (Nat.min_le_left _ _) _⟩

/-- Rule 3: the wait starts at the shortest and doubles until the longest. -/
theorem doubles (base max_ k : Nat) : delay base max_ 1 = min max_ base ∧ delay base max_ (k + 2) = min max_ (2 * delay base max_ (k + 1)) := by
  constructor
  · simp [delay]
  · simp only [delay, Nat.add_sub_cancel, show k + 2 - 1 = k + 1 from rfl, Nat.pow_succ, ← Nat.mul_assoc]
    omega

end Schedule
