/-!
# How a client's pushed writes join into one

Writes of one client with consecutive ids commit as one, which gives each row its last values. What cannot join ends the run: a write of
another client or past a gap, one the cloud says cannot join, one past the rows a run may change, and one that puts a row an earlier
write of the run patched without giving every column patched: were the row missing, the patch alone would have done nothing.

Rows of all tables, columns, and values are numbers. Left out: which writes the cloud lets join, and that it runs the writes one by one
when the database refuses the rows they end with.
-/

namespace Runs

/-- A change of a row: a put makes it if missing, a patch does nothing then. Its columns are given once each. -/
structure Change where
  put : Bool
  key : Nat
  row : List (Nat × Nat)
  deriving DecidableEq, Repr

/-- The values of every column of each row there is. -/
abbrev Db := Nat → Option (Nat → Nat)

/-- The value given for a column. -/
def given (row : List (Nat × Nat)) (c : Nat) : Option Nat := (row.find? (·.1 == c)).map (·.2)

/-- A row's values under those given. -/
def over (values : Nat → Nat) (row : List (Nat × Nat)) : Nat → Nat := fun c => (given row c).getD (values c)

/-- What a change makes of its row, whose columns hold `fresh` where a put that makes it leaves them out. -/
def Change.on (fresh : Nat → Nat) (c : Change) (row : Option (Nat → Nat)) : Option (Nat → Nat) :=
  if c.put then some (over (row.getD fresh) c.row) else row.map (over · c.row)

def Db.write (fresh : Nat → Nat) (db : Db) (c : Change) : Db := fun k => if k = c.key then c.on fresh (db k) else db k

/-- Whether a change writes its row, which the commit then names and devices hear of: a put that makes it or gives it any column, or a patch
giving a column another value. -/
def Change.writes (c : Change) : Option (Nat → Nat) → Bool
  | none => c.put
  | some values => if c.put then !c.row.isEmpty else c.row.any fun (column, v) => decide (v ≠ values column)

/-- The rows changes write, first to last. -/
def wrote (fresh : Nat → Nat) : Db → List Change → List Nat
  | _, [] => []
  | db, c :: cs => (if c.writes (db c.key) then [c.key] else []) ++ wrote fresh (db.write fresh c) cs

/-- A row of a run: its changes so far as one, and the columns patched while no write put it. -/
structure Row where
  change : Change
  patched : List Nat
  deriving Repr

/-- The values given with those of a later change over them. -/
def merge (row later : List (Nat × Nat)) : List (Nat × Nat) := later ++ row.filter fun (c, _) => (given later c).isNone

/-- A row with one more change, unless it cannot join. -/
def Row.join (known : Option Row) (c : Change) : Option Row :=
  match known with
  | none => some ⟨c, if c.put then [] else c.row.map (·.1)⟩
  | some r =>
    if c.put && r.patched.any fun column => (given c.row column).isNone then none
    else some ⟨⟨c.put || r.change.put, c.key, merge r.change.row c.row⟩, if c.put || r.change.put then [] else r.patched ++ c.row.map (·.1)⟩

/-- The rows with one more change, its row last. -/
def joinOne (rows : List Row) (c : Change) : Option (List Row) :=
  (Row.join (rows.find? (·.change.key == c.key)) c).map fun row => rows.filter (·.change.key != c.key) ++ [row]

/-- The rows with one more write, unless it cannot join or they are more than `room`. -/
def join (room : Nat) (rows : List Row) (cs : List Change) : Option (List Row) :=
  (cs.foldlM joinOne rows).filter (·.length ≤ room)

/-- A pushed write: its changes, or none if the cloud says it cannot join. -/
structure Write where
  client : Nat
  id : Nat
  changes : Option (List Change)

/-- Joins the writes of a client from an id on, as far as they go: the rows, and how many joined. -/
def joinAll (room client : Nat) : Nat → List Row → List Write → List Row × Nat
  | _, rows, [] => (rows, 0)
  | id, rows, w :: ws =>
    if w.client = client ∧ w.id = id then
      match w.changes.bind (join room rows) with
      | some rows' => let (all, n) := joinAll room client (id + 1) rows' ws; (all, n + 1)
      | none => (rows, 0)
    else (rows, 0)

/-- The run the first write starts: how many writes, and their changes as one write. None below two writes. -/
def run (room : Nat) : List Write → Option (Nat × List Change)
  | [] => none
  | w :: ws =>
    let (rows, n) := joinAll room w.client w.id [] (w :: ws)
    if n < 2 then none else some (n, rows.map (·.change))

end Runs
