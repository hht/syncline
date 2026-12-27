import Lean.Data.Json
import Spec.Cached
import Spec.Pull
import Spec.Push
import Spec.Rebase
import Spec.Retries
import Spec.Runs
import Spec.Schedule

/-!
# difftest

Reads one JSON input per line, `{"function": ..., "input": ...}`, and writes one JSON result per line, for the tests that run the code
and these definitions on the same inputs. Functions:

- `failed`: `{"delays", "last", "count", "started", "now"}` to how the query stands (`Retries.failed`, or `Retries.fresh` when `last` is null).
- `play`: `{"delays", "limit", "broken", "events", "stop"}` to `[[time, state], ...]`, each run in order with what the query then shows
  (`Retries.play`), the first one at 0. `broken` holds `[from, until]` pairs and `events` `[time, "change" | "again"]` pairs.
- `push`: `{"relevant", "events"}` to `[message, record]` for each event of a connection (`Push.step`). `relevant` holds
  `[incarnation, version]` pairs, each event `{"base", "incarnation", "version", "flag"}`: a round carrying rows or not, or, without
  `base`, a catch-up at the device's `cookie`, answered or not.
- `pull`: a space, a subscription, a position, and the characters a chunk holds to `{"ops", "done", "position"}` of each chunk from there
  (`Pull.chunk`): one that reads any number of rows, and, if `limited`, one stopped for its rows after each number of steps; see
  `Pull.ChunkInput`.
- `run`: `{"room", "writes", "rows"}` to the run the first write starts, `{"length", "changes", "wrote", "after"}` or null: how many
  joined, their changes, the keys these write in a database of `rows`, `[key, values]` pairs, and its rows after (`Runs.run`). A write is
  `{"client", "id", "changes"}`, its changes null if it cannot join, a change `{"put", "key", "row"}`, its row `[column, value]` pairs.
- `schedule`: a list of events to the table, the runs under way, and the alarm after each (`Schedule.step`, `Schedule.alarm`); see
  `Schedule.EventInput`.
- `rebase`: a schema and a list of events to how the device stands after each: whether it took the event, whether it asks for every row, its
  rows, and its pending writes (`Rebase.Device`); see `Rebase.EventInput`.
- `land`: a device and a message to the version it holds after it (`Push.Device.land`); see `Push.LandInput`.
- `cached`: a list of events to how a device of a shared space stands after each: its version, its rows, where the chunks kept aside lead,
  and the version it asks a copy to be no older than (`Cached.Mirror`); see `Cached.EventInput`.

`delays` holds the delay before each retry, its last one that of every later retry.
-/

open Lean

namespace Retries
deriving instance FromJson, ToJson for Failing

def delayOf (delays : List Nat) (n : Nat) : Nat := (delays[n]?).getD (delays.getLast?.getD 0)

structure FailedInput where
  delays : List Nat
  last : Option Failing
  count : Nat
  started : Nat
  now : Nat
  deriving FromJson

structure PlayInput where
  delays : List Nat
  limit : Nat
  broken : List (Nat × Nat)
  events : List (Nat × String)
  stop : Nat
  deriving FromJson

def eventOf : String → Except String Event
  | "change" => return .change
  | "again" => return .again
  | other => throw s!"unknown event {other}"

def stateName : State → String
  | .rows => "rows"
  | .error => "error"
  | .failing _ => "failing"
end Retries

namespace Push
deriving instance ToJson for Pushed

structure EventInput where
  base : Option Nat
  cookie : Nat
  incarnation : Nat
  version : Nat
  flag : Bool
  deriving FromJson

structure PlayInput where
  relevant : List (Nat × Nat)
  events : List EventInput
  deriving FromJson

def eventOf (e : EventInput) : Event :=
  match e.base with
  | some base => .round ⟨e.incarnation, base, e.version, e.flag⟩
  | none => .catchUp e.cookie e.incarnation e.version e.flag

def messageJson : Message → Json
  | .rows i base v c => Json.mkObj [("incarnation", i), ("base", base), ("version", v), ("changes", toJson c)]
  | .hint i v => Json.mkObj [("incarnation", i), ("hint", v)]

/-- Each event's message, null for none, with the record it leaves. -/
def steps (i : PlayInput) : List Json :=
  let relevant := fun a b => i.relevant.contains (a, b)
  let run := i.events.foldl (init := ((none : Option Pushed), ([] : List Json))) fun (p, out) e =>
    let (m, p') := step relevant p (eventOf e)
    (p', Json.arr #[(m.map messageJson).getD .null, toJson p'] :: out)
  run.2.reverse

/-- A device at `cookie`, told of `version`, with the rows after `base` if it is there. -/
structure LandInput where
  incarnation : Nat
  cookie : Nat
  told : Nat
  base : Option Nat
  version : Nat
  deriving FromJson

/-- The device's version after the message. -/
def landed (i : LandInput) : Nat :=
  let message := match i.base with | some base => Message.rows i.told base i.version [] | none => .hint i.told i.version
  ((⟨i.incarnation, i.cookie, fun _ => True⟩ : Device).land message).cookie
end Push

namespace Pull

structure ChunkInput where
  tables : Nat
  size : Nat
  /-- Table, key, value, and buckets of each row. -/
  rows : List (Nat × Nat × Nat × List Nat)
  synced : List Nat
  /-- Table and bucket. -/
  covers : List (Nat × Nat)
  since : List Nat
  /-- Per commit, table, key or null for a table that left, and buckets. -/
  commits : List (List (Nat × Option Nat × List Nat))
  sub : List Nat
  from_ : Option Nat
  to : Nat
  cleared : Bool
  /-- Table, after, and until. -/
  ranges : List (Nat × Option Nat × Option Nat)
  added : List Nat
  /-- Table, bucket, and key. -/
  scan : Option (Nat × Option (Nat × Nat))
  at_ : Nat
  skip : Nat
  chars : Nat
  given : Nat
  limited : Bool
  /-- The characters of dropping a table, a range, each bound of it, putting a row without its value's digits, and deleting one. -/
  sizes : Nat × Nat × Nat × Nat × Nat × Nat
  deriving FromJson

def spaceOf (i : ChunkInput) : Space where
  tables := i.tables
  size := i.size
  rows := fun t k => (i.rows.find? fun (t', k', _) => t' == t && k' == k).map fun (_, _, v, own) => (v, own)
  synced := i.synced.contains
  covers := fun t b => i.covers.contains (t, b)
  since := fun t => i.since.getD t 0
  log := i.commits.map (·.map fun (t, k, own) => match k with | some k => .row t k own | none => .leave t)

def roundOf (i : ChunkInput) : Round :=
  ⟨i.from_, i.to, i.cleared, fun t => (i.ranges.find? (·.1 == t)).map fun (_, after, until_) => ⟨after, until_⟩, i.added⟩

def sizeOf (i : ChunkInput) : Op → Nat :=
  let (whole, range, after, until_, put, del) := i.sizes
  fun
  | .drop _ r => if r = .whole then whole else range + (if r.after.isSome then after else 0) + if r.until_.isSome then until_ else 0
  | .put _ _ v => put + (toString v).length
  | .del .. => del

def opJson : Op → Json
  | .drop t r => Json.arr #["drop", t, toJson r.after, toJson r.until_]
  | .put t k v => Json.arr #["put", t, k, v]
  | .del t k => Json.arr #["del", t, k]

def answers (i : ChunkInput) : List Json :=
  let run (stop : Nat → Bool) := chunk (spaceOf i) i.sub ⟨stop, i.chars, sizeOf i⟩ 100000 i.given ⟨roundOf i, i.scan, i.at_, i.skip⟩
  let whole := run fun _ => false
  let cuts := if i.limited then (List.range whole.1.steps).map fun n => run (n + 1 ≤ ·) else []
  (whole :: cuts).map fun (c, done) =>
    let p := c.pos
    let next := Json.mkObj [("from", toJson p.round.from_), ("to", p.round.to), ("scan", toJson p.scan), ("at", p.at_), ("skip", p.skip)]
    Json.mkObj [("ops", Json.arr (c.ops.map opJson).toArray), ("done", done), ("position", if done then .null else next)]
end Pull

namespace Cached
open Pull (Op Position)

structure OpInput where
  op : String
  table : Nat
  key : Nat
  value : Nat
  deriving FromJson

/-- `op` is `copy`, a chunk taken, `next` numbering the position it leads to; `drop`, the version and the chunks kept aside dropped; or
`hear`, a later version heard of, or forgotten. `heard` is the latest version the device heard of. Fields an event does not use are read all the same. -/
structure EventInput where
  op : String
  seen : Nat
  sub : List Nat
  clears : Bool
  ops : List OpInput
  next : Nat
  done : Bool
  heard : Option Nat
  deriving FromJson

/-- Tables, keys of each, and events. -/
structure DeviceInput where
  tables : Nat
  size : Nat
  events : List EventInput
  deriving FromJson

def opOf (o : OpInput) : Except String Op :=
  match o.op with
  | "drop" => pure (.drop o.table .whole)
  | "put" => pure (.put o.table o.key o.value)
  | "del" => pure (.del o.table o.key)
  | other => throw s!"unknown operation {other}"

/-- A position is told apart by its number alone. -/
def numbered (n : Nat) : Position := Pull.restingAt n

def answer (i : DeviceInput) : Except String Json := do
  let start : Mirror := ⟨fun _ _ => none, none, [], none⟩
  let (_, answers) ← i.events.foldlM (init := (start, ([] : List Json))) fun (m, answers) e => do
    let m ← match e.op with
      | "copy" => pure (m.take ⟨e.seen, e.sub, e.clears, ← e.ops.mapM opOf, numbered e.next, e.done⟩)
      | "drop" => pure { m with version := none, stage := none }
      | "hear" => pure m
      | other => throw s!"unknown event {other}"
    -- Rows listed once, as each event would else look them up through all before it
    let rows := (List.range i.tables).flatMap fun t => (List.range i.size).filterMap fun k => (m.rows t k).map fun v => (t, k, v)
    let json := Json.mkObj [("version", toJson m.version), ("rows", Json.arr (rows.map fun (t, k, v) => Json.arr #[t, k, v]).toArray),
      ("next", toJson (m.stage.map (·.next.at_))), ("floor", toJson (m.floor e.heard))]
    pure ({ m with rows := fun t k => (rows.find? fun (t', k', _) => t' == t && k' == k).map (·.2.2) }, json :: answers)
  return Json.arr answers.reverse.toArray
end Cached

namespace Rebase
structure ReferenceInput where
  table : Nat
  column : Nat
  parent : Nat
  deriving FromJson

/-- A statement of the app, or an operation of the cloud: `values` holds columns and values, `row` a whole row. -/
structure ChangeInput where
  op : String
  table : Nat
  key : Nat
  values : List (Nat × Nat)
  row : List Nat
  deriving FromJson

/-- `op` is `wrote`, a write of the app, `changes` its statements: `del` a row, `patch` some columns of a row that is there, `put` a whole
row; `land`, changes of the cloud, in one piece or not, with the last write it confirms of each client; `opened`, the app opened again;
`discard`, the pending writes given up; or `other`, a row changed behind the device's back, gone if `row` is null. Fields an event does not use are read all the same. -/
structure EventInput where
  op : String
  client : Nat
  id : Nat
  changes : List ChangeInput
  chunked : Bool
  confirmed : List (Nat × Nat)
  table : Nat
  key : Nat
  row : Option (List Nat)
  deriving FromJson

structure DeviceInput where
  size : Nat
  /-- Per table, its columns but the key. -/
  widths : List Nat
  references : List ReferenceInput
  events : List EventInput
  deriving FromJson

/-- The rows after a statement of the app, which SQLite runs as it is. -/
def stated (db : Db) (c : ChangeInput) : Except String Db :=
  let set (f : Option Row → Option Row) : Db := fun k => if k = (c.table, c.key) then f (db k) else db k
  match c.op with
  | "put" => pure (set fun _ => some c.row)
  | "patch" => pure (set (·.map (given · c.values)))
  | "del" => pure (set fun _ => none)
  | other => throw s!"unknown statement {other}"

def changeJson : Change → Json
  | .put (t, k) values => Json.arr #["put", t, k, toJson values]
  | .patch (t, k) values => Json.arr #["patch", t, k, toJson values]
  | .del (t, k) => Json.arr #["del", t, k]

def opOf (c : ChangeInput) : Except String Op :=
  match c.op with
  | "clear" => pure .clear
  | "drop" => pure (.drop c.table)
  | "put" => pure (.put (c.table, c.key) c.row)
  | "del" => pure (.del (c.table, c.key))
  | other => throw s!"unknown operation {other}"

def answer (i : DeviceInput) : Except String Json := do
  let keys := (List.range i.widths.length).flatMap fun t => (List.range i.size).map fun k => (t, k)
  let S : Schema := ⟨keys, fun t => i.widths.getD t 0, i.references.map fun r => ⟨r.table, r.column, r.parent⟩⟩
  let (_, answers) ← i.events.foldlM (init := ((⟨fun _ => none, [], true⟩ : Device), ([] : List Json))) fun (d, answers) e => do
    let confirmed (c : Nat) := ((e.confirmed.find? (·.1 == c)).map (·.2)).getD 0
    let (took, now) ← match e.op with
      | "wrote" =>
        let after := d.wrote S e.client e.id (← e.changes.foldlM stated d.rows)
        pure (after.isSome, after.getD d)
      | "land" =>
        let ops ← e.changes.mapM opOf
        pure ((d.take S e.chunked ops confirmed).isSome, d.land S e.chunked ops confirmed)
      | "opened" => pure ((d.take S true [] fun _ => 0).isSome, d.opened S)
      | "discard" => pure ((undoAll d.rows d.pending).isSome, d.discard)
      | "other" => pure (true, { d with rows := fun k => if k = (e.table, e.key) then e.row else d.rows k })
      | other => throw s!"unknown event {other}"
    -- Rows listed once, as each event would else look them up through all before it
    let rows := keys.filterMap fun k => (now.rows k).map fun row => (k, row)
    let json := Json.mkObj [("took", took), ("asks", now.asks),
      ("rows", Json.arr (rows.map fun ((t, k), row) => Json.arr #[t, k, toJson row]).toArray),
      ("pending", Json.arr (now.pending.map fun p => Json.arr #[p.client, p.id, Json.arr (p.changes.map changeJson).toArray]).toArray)]
    pure ({ now with rows := fun k => (rows.find? (·.1 == k)).map (·.2) }, json :: answers)
  return Json.arr answers.reverse.toArray
end Rebase

namespace Runs
deriving instance FromJson, ToJson for Change

structure WriteInput where
  client : Nat
  id : Nat
  changes : Option (List Change)
  deriving FromJson

structure RunInput where
  room : Nat
  writes : List WriteInput
  rows : List (Nat × List Nat)
  deriving FromJson

def answer (i : RunInput) : Json :=
  match run i.room (i.writes.map fun w => ⟨w.client, w.id, w.changes⟩) with
  | some (length, changes) =>
    let fresh : Nat → Nat := fun _ => 0
    let db : Db := fun k => (i.rows.find? (·.1 == k)).map fun (_, values) column => values.getD column 0
    let after := changes.foldl (Db.write fresh) db
    let keys := (i.rows.map (·.1) ++ changes.map (·.key)).eraseDups.mergeSort
    let rows := keys.filterMap fun k => (after k).map fun values => (k, (List.range 4).map values)
    Json.mkObj [("length", length), ("changes", toJson changes), ("wrote", toJson (wrote fresh db changes)), ("after", toJson rows)]
  | none => .null
end Runs

namespace Schedule
/-- `op` names an event of `Schedule.Event`; `finish` settles a task and clears it, `wait` holding the bounds of its waits if it fails, and `begin`
runs the alarm set for `due`.
Fields an event does not use are read all the same. -/
structure EventInput where
  op : String
  name : Nat := 0
  due : Nat := 0
  release : Bool := false
  now : Nat := 0
  more : Bool := false
  wait : Option (Nat × Nat) := none
  deriving FromJson

def eventsOf (i : EventInput) : Except String (List Event) :=
  match i.op with
  | "by" => pure [.by_ i.name i.due i.release]
  | "at" => pure [.at_ i.name i.due]
  | "cancel" => pure [.cancel i.name]
  | "begin" => pure [.begin_ i.now]
  | "finish" =>
    let outcome := match i.wait with | some (base, max_) => .failed base max_ | none => if i.more then .more else .done
    pure [.settle i.name i.now outcome, .clear i.name]
  | "reset" => pure [.reset]
  | other => throw s!"unknown event {other}"

def entryJson (e : Entry) : Json := Json.arr #[e.name, e.due, toJson (if e.leased then (-1 : Int) else e.failures), e.resets]

def answer (events : List EventInput) : Except String Json := do
  let (_, _, answers) ← events.foldlM (init := ((⟨[], []⟩ : State), (none : Option Nat), ([] : List Json))) fun (s, ran, answers) i => do
    let s := (← eventsOf i).foldl step s
    let ran := match i.op with | "begin" => some i.due | "reset" => none | _ => ran
    let table := s.table.mergeSort fun a b => decide (a.name ≤ b.name)
    let runs := (s.runs.map (·.name)).mergeSort (· ≤ ·)
    pure (s, ran, Json.mkObj [("table", Json.arr (table.map entryJson).toArray), ("runs", toJson runs), ("alarm", toJson (alarm s.table ran))]
      :: answers)
  return Json.arr answers.reverse.toArray
end Schedule

open Retries

def answer (function : String) (input : Json) : Except String Json := do
  match function with
  | "failed" => do
    let i : FailedInput ← fromJson? input
    let d := delayOf i.delays
    return toJson (match i.last with | some r => failed d r i.count i.started i.now | none => fresh d i.count i.now)
  | "play" => do
    let i : PlayInput ← fromJson? input
    let events ← i.events.mapM fun (at_, name) => return (at_, ← eventOf name)
    let broken := fun now => i.broken.any fun (start, stop) => start ≤ now && now < stop
    let runs := play (delayOf i.delays) i.limit broken i.stop 100000 ((0, .again) :: events) .rows []
    return toJson (runs.reverse.map fun (at_, s) => (at_, stateName s))
  | "push" => return toJson (Push.steps (← fromJson? input))
  | "land" => return toJson (Push.landed (← fromJson? input))
  | "pull" => return toJson (Pull.answers (← fromJson? input))
  | "cached" => Cached.answer (← fromJson? input)
  | "rebase" => Rebase.answer (← fromJson? input)
  | "run" => return Runs.answer (← fromJson? input)
  | "schedule" => Schedule.answer (← fromJson? input)
  | other => throw s!"unknown function {other}"

partial def loop (stdin stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then return
  let result := do
    let j ← Json.parse line
    answer (← j.getObjValAs? String "function") (← j.getObjVal? "input")
  match result with
  | .ok j => stdout.putStrLn j.compress
  | .error e => throw (IO.userError s!"difftest: {e} in {line.trimAscii}")
  loop stdin stdout

def main : IO Unit := do
  loop (← IO.getStdin) (← IO.getStdout)
