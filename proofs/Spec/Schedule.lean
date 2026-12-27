/-!
# When the tasks of an object run

Tasks share the one alarm an object has, through a table of when each is due. A run of the alarm takes every task due, first leasing its
entry, so that a task a reset cuts off runs again once the lease ends. A task that keeps cutting runs off runs alone, and after a few
times waits a day.

Names and times are numbers, times in milliseconds. Left out: what the tasks do, and that every change of the table arms the alarm.
-/

namespace Schedule

/-- How long a task whose run did not finish waits, and how often in a row before it waits for `pause` instead. -/
def lease : Nat := 900000
def pause : Nat := 86400000
def limit : Nat := 3

/-- A task in the table: when it is due, how often it failed in a row, whether a run leases it, and how many runs in a row did not finish,
the one under way included. -/
structure Entry where
  name : Nat
  due : Nat
  failures : Nat
  leased : Bool
  resets : Nat
  deriving DecidableEq, Repr

/-- Each task has one entry at most. -/
abbrev Table := List Entry

def get (t : Table) (name : Nat) : Option Entry := t.find? (·.name == name)

/-- Changes the entry of a task, if it has one. -/
def edit (t : Table) (name : Nat) (f : Entry → Entry) : Table := t.map fun e => if e.name = name then f e else e

/-- Has a task run by a time: no later than it would, unless it waits out failures. It takes the entry from a run under way only if
`release`, so that the task runs again after it. -/
def by_ (t : Table) (name due : Nat) (release : Bool) : Table :=
  match get t name with
  | none => t ++ [⟨name, due, 0, false, 0⟩]
  | some e =>
    if e.leased && release || !e.leased && e.failures == 0 && decide (due < e.due) then
      edit t name fun e => { e with due, failures := 0, leased := false }
    else t

/-- Drops a task. -/
def cancel (t : Table) (name : Nat) : Table := t.filter (·.name != name)

/-- Has a task run at a time, whatever its entry says. -/
def put (t : Table) (e : Entry) : Table := cancel t e.name ++ [e]

/-- A task under way, with the failures in a row before. -/
structure Run where
  name : Nat
  failures : Nat
  deriving DecidableEq, Repr

/-- The task due that cut runs off: the one that did least often, then the first by name. -/
def suspect (t : Table) (now : Nat) : Option Entry :=
  ((t.filter fun e => decide (e.due ≤ now) && decide (0 < e.resets)).mergeSort
    fun a b => decide (a.resets < b.resets) || a.resets == b.resets && decide (a.name ≤ b.name)).head?

def Entry.start (now : Nat) (e : Entry) : Entry := { e with due := now + lease, failures := 0, leased := true, resets := e.resets + 1 }

def Entry.rest (now : Nat) (e : Entry) : Entry := { e with due := now + pause, failures := max e.failures 1, leased := false, resets := limit - 1 }

/-- What the alarm starts, with the table after: a suspect alone, or nothing if it has to wait, else every task due. -/
def begin_ (t : Table) (now : Nat) : Table × List Run :=
  match suspect t now with
  | some s => if limit ≤ s.resets then (edit t s.name (·.rest now), []) else (edit t s.name (·.start now), [⟨s.name, s.failures⟩])
  | none =>
    (t.map fun e => if e.due ≤ now then e.start now else e, (t.filter fun e => decide (e.due ≤ now)).map fun e => ⟨e.name, e.failures⟩)

/-- How a task ends: with nothing left, with more to do, or failing, with the bounds of its waits. -/
inductive Outcome where
  | done
  | more
  | failed (base max : Nat)

/-- The wait after failure `n` in a row, doubling. -/
def delay (base max_ n : Nat) : Nat := min max_ (base * 2 ^ (n - 1))

/-- What the end of a task leaves in the table. -/
def settle (t : Table) (r : Run) (now : Nat) : Outcome → Table
  | .done => t
  | .more => by_ t r.name now true
  | .failed base max_ => put t ⟨r.name, now + delay base max_ (r.failures + 1), r.failures + 1, false, 0⟩

/-- A task's run is over: its entry goes, unless the task was scheduled since it started. -/
def clear (t : Table) (name : Nat) : Table :=
  edit (t.filter fun e => !(e.name == name && e.leased)) name fun e => { e with resets := 0 }

inductive Event where
  | by_ (name due : Nat) (release : Bool)
  | at_ (name due : Nat)
  | cancel (name : Nat)
  | begin_ (now : Nat)
  | settle (name now : Nat) (outcome : Outcome)
  | clear (name : Nat)
  /-- The object resets: its table stays, the runs under way are gone. -/
  | reset

structure State where
  table : Table
  runs : List Run

/-- What an event does. The alarm runs once at a time. -/
def step (s : State) : Event → State
  | .by_ name due release => { s with table := by_ s.table name due release }
  | .at_ name due => { s with table := put s.table ⟨name, due, 0, false, 0⟩ }
  | .cancel name => { s with table := cancel s.table name }
  | .begin_ now => if s.runs.isEmpty then let (table, runs) := begin_ s.table now; ⟨table, runs⟩ else s
  | .settle name now outcome =>
    match s.runs.find? (·.name == name) with
    | some r => { s with table := settle s.table r now outcome }
    | none => s
  | .clear name =>
    if s.runs.any (·.name == name) then ⟨clear s.table name, s.runs.filter (·.name != name)⟩ else s
  | .reset => { s with runs := [] }

/-- When the alarm is set for: the earliest task due, though later than the time of the run it last had, or none without a task. -/
def alarm (t : Table) (ran : Option Nat) : Option Nat :=
  (t.map (·.due)).min?.map fun due => match ran with | some r => max due (r + 1) | none => due

end Schedule
