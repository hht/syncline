import Lean.Data.Json
import Spec.Push
import Spec.Retries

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
end Push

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
