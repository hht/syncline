/-!
# How a device keeps its own writes over the cloud's rows

A device shows a write at once and keeps it pending until the cloud confirms it, with a record of what it changed. When changes come from
the cloud, the device undoes its pending writes last to first by their records, changes the cloud's rows, drops the writes confirmed, and
does the rest again, recording anew. One that no longer goes through, as when the cloud deleted the row it refers to, changes nothing
here and stays pending, for the cloud to decide. If a write does not come undone, the device leaves all as it is and asks the cloud for
every row again.

Tables, keys, columns, and values are numbers. A value 0 is null, and a value `v + 1` in a column that refers to a table names its row
`v`. Left out: the limits on a write's size, constraints and triggers of the app, which can refuse a write or its undoing, columns with a
default, cloud rows that do not fit the app's columns, columns and tables that leave sync or only a newer release knows, and drops of a
range of keys.
-/

namespace Rebase

/-- A row's table and key. -/
abbrev Key := Nat × Nat

/-- The values of a row's columns. -/
abbrev Row := List Nat

abbrev Db := Key → Option Row

/-- A column of a table that names a row of another. -/
structure Reference where
  table : Nat
  column : Nat
  parent : Nat

structure Schema where
  /-- Every row there can be. -/
  keys : List Key
  width : Nat → Nat
  references : List Reference

inductive Change where
  | put (key : Key) (values : List (Nat × Nat))
  | patch (key : Key) (values : List (Nat × Nat))
  | del (key : Key)
  deriving DecidableEq, Repr

def Change.key : Change → Key
  | .put k _ | .patch k _ | .del k => k

def given (row : Row) (values : List (Nat × Nat)) : Row :=
  row.mapIdx fun column v => ((values.find? (·.1 == column)).map (·.2)).getD v

variable (S : Schema)

/-- The rows a row refers to. -/
def refersTo (db : Db) (k : Key) : List Key :=
  match db k with
  | none => []
  | some row => S.references.filterMap fun r =>
    if r.table = k.1 then match row.getD r.column 0 with | 0 => none | v + 1 => some (r.parent, v) else none

/-- A row made or changed; deletions come later. -/
def upsert (db : Db) (c : Change) : Db := fun k =>
  if k ≠ c.key then db k
  else match c with
    | .put _ values => some (given ((db k).getD (List.replicate (S.width k.1) 0)) values)
    | .patch _ values => (db k).map (given · values)
    | .del _ => db k

/-- Rows gone, with those that refer to them, and so on. -/
def gone (db : Db) : Nat → List Key → List Key
  | 0, keys => keys
  | n + 1, keys =>
    let more := S.keys.filter fun k => !keys.contains k && (refersTo S db k).any keys.contains
    if more.isEmpty then keys else gone db n (keys ++ more)

/-- The row a change deletes, if it is there. -/
def Change.deletes (db : Db) : Change → Option Key
  | .del k => if (db k).isSome then some k else none
  | _ => none

/-- The rows made and changed by a write, before its deletions. -/
def made (db : Db) (cs : List Change) : Db := cs.foldl (upsert S) db

/-- The rows after a write: rows made and changed, then rows deleted with all that refer to them. Refused if a row it made or changed
refers to one that is not there. -/
def write (db : Db) (cs : List Change) : Option Db :=
  let made := made S db cs
  let deleted := gone S made S.keys.length (cs.filterMap (·.deletes made))
  let after : Db := fun k => if deleted.contains k then none else made k
  let stands : Change → Bool := fun c => match c with
    | .del _ => true
    | c => (refersTo S after c.key).all fun p => (after p).isSome
  if cs.all stands then some after else none

/-- The values that differ in a row, by column. -/
def differing (before after : Row) : List (Nat × Nat) :=
  (after.zipIdx.filter fun (v, column) => before.getD column 0 ≠ v).map fun (v, column) => (column, v)

/-- What the app's statements come to, as the changes of a write: what each row was before them and is after, whatever it was between. -/
def changes (before after : Db) : List Change := S.keys.filterMap fun k =>
  match before k, after k with
  | none, some row => some (.put k (row.zipIdx.map fun (v, column) => (column, v)))
  | some _, none => some (.del k)
  | some row, some row' => if row = row' then none else some (.patch k (differing row row'))
  | none, none => none

/-- What a write changed of a row: what was there, and what then. -/
structure Edit where
  key : Key
  before : Option Row
  after : Option Row
  deriving DecidableEq, Repr

/-- The rows two states differ in. -/
def diff (before after : Db) : List Edit :=
  (S.keys.filter fun k => decide (before k ≠ after k)).map fun k => ⟨k, before k, after k⟩

/-- The values that changed put back in a row, or none if one of them is no longer what the change left. -/
def putBack : (before after row : Row) → Option Row
  | b :: bs, a :: as, v :: vs => if b = a then (putBack bs as vs).map (v :: ·) else if v = a then (putBack bs as vs).map (b :: ·) else none
  | before, _, _ => some before

/-- A change of a row undone in the row now there, or none if it does not fit it. -/
def Edit.undo (e : Edit) (now : Option Row) : Option (Option Row) :=
  match e.before, e.after, now with
  | some before, some after, some row => (putBack before after row).map some
  | _, _, _ => if now = e.after then some e.before else none

/-- A write undone by its record, or none if the rows do not fit it. -/
def undo (db : Db) (record : List Edit) : Option Db :=
  if record.all fun e => (e.undo (db e.key)).isSome then
    some fun k => match record.find? (·.key == k) with
      | some e => (e.undo (db k)).getD none
      | none => db k
  else none

/-- A write not confirmed: who wrote it, its number, what it writes, and the record of what it changed. -/
structure Pending where
  client : Nat
  id : Nat
  changes : List Change
  record : List Edit

structure Device where
  rows : Db
  pending : List Pending
  /-- Whether the device asks the cloud for every row, as at first. -/
  asks : Bool

/-- A write done on some rows, with its record: it changes nothing if refused. -/
def replay (db : Db) (p : Pending) : Db × Pending :=
  match write S db p.changes with
  | some after => (after, { p with record := diff S db after })
  | none => (db, { p with record := [] })

def replayAll (db : Db) : List Pending → Db × List Pending
  | [] => (db, [])
  | p :: ps => let (db, p) := replay S db p; let (db, ps) := replayAll db ps; (db, p :: ps)

/-- Pending writes undone, last to first. -/
def undoAll (db : Db) (ps : List Pending) : Option Db := ps.foldr (fun p db => db.bind (undo · p.record)) (some db)

/-- A write of the app whose statements leave the rows `body`, or none if refused. Statements that change nothing are no write. -/
def Device.wrote (d : Device) (client id : Nat) (body : Db) : Option Device :=
  let cs := changes S d.rows body
  if cs.isEmpty then some d
  else (write S d.rows cs).map fun after => { d with rows := after, pending := d.pending ++ [⟨client, id, cs, diff S d.rows after⟩] }

/-- An operation of the cloud. -/
inductive Op where
  | clear
  | drop (table : Nat)
  | put (key : Key) (row : Row)
  | del (key : Key)
  deriving DecidableEq

def Db.apply (db : Db) : Op → Db
  | .clear => fun _ => none
  | .drop t => fun k => if k.1 = t then none else db k
  | .put key row => fun k => if k = key then some row else db k
  | .del key => fun k => if k = key then none else db k

/-- The writes the cloud has not confirmed, given the last one it did of each client. -/
def waiting (confirmed : Nat → Nat) (ps : List Pending) : List Pending := ps.filter fun p => decide (confirmed p.client < p.id)

/-- Whether changes from the cloud replace every row. -/
def full (ops : List Op) : Bool := ops.head? = some .clear

/-- Changes from the cloud taken, or none if a pending write does not come undone. Nothing is undone when they replace every row, nor when
there are none, landing in one piece (`chunked` if not) and confirming nothing. -/
def Device.take (d : Device) (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) : Option Device :=
  if ops.isEmpty && !chunked && d.pending.all fun p => decide (confirmed p.client < p.id) then some d
  else (if full ops then some d.rows else undoAll d.rows d.pending).map fun base =>
    let (rows, pending) := replayAll S (ops.foldl Db.apply base) (waiting confirmed d.pending)
    ⟨rows, pending, d.asks && !full ops⟩

/-- Changes from the cloud landed: all stays as it was if they are not taken, but for asking for every row. -/
def Device.land (d : Device) (chunked : Bool) (ops : List Op) (confirmed : Nat → Nat) : Device :=
  (d.take S chunked ops confirmed).getD { d with asks := true }

/-- The app opened again: its tables may have changed, so the pending writes are undone and done again. -/
def Device.opened (d : Device) : Device := d.land S true [] fun _ => 0

/-- The pending writes given up, to have every row from the cloud again: without any row until then if one does not come undone. -/
def Device.discard (d : Device) : Device := ⟨(undoAll d.rows d.pending).getD fun _ => none, [], true⟩

end Rebase
