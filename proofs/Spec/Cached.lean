import Spec.Pull

/-!
# How a device lands chunks that may come from a cache

The chunks of a shared space are cached by what they were asked for, so a device can get one computed before the chunk it continues, from
an older state of the space. It keeps chunks aside until a last one comes that is no older than any of them, which then lands with them. A
last one that is older is kept aside too, and the pull goes on from its version, asking for no copy older than what the device has seen.

Versions number the states of the space. Left out: spaces rebuilt, whose positions the new one refuses, and that an answer to anything but
the device's latest request is refused.
-/

namespace Cached

open Pull (Op Position Space Cut Device)

/-- A chunk as a cache may hold it: the version of the space it was computed at, whom it is for, whether every row goes before it if
it starts a pull, what it holds, where it leads, and whether it is the last. -/
structure Copy where
  seen : Nat
  sub : List Nat
  clears : Bool
  ops : List Op
  next : Position
  done : Bool

def copy (s : Space) (sub : List Nat) (cut : Cut) (fuel before : Nat) (p : Position) : Copy :=
  let (c, done) := Pull.chunk s sub cut fuel before p
  ⟨s.log.length, sub, p.round.cleared, c.ops, if done then Pull.restingAt s.log.length else c.pos, done⟩

/-- The rows a shard pushes to a subscription: those of its buckets that commits after version `base` changed, each as it now is. They land
as the only and last chunk of a pull does. -/
def push (s : Space) (sub : List Nat) (base : Nat) : Copy :=
  let ops := (s.log.drop base).flatten.filterMap fun
    | .row t k own => if own.any (sub.contains ·) then some (match s.shown sub t k with | some v => .put t k v | none => .del t k) else none
    | .leave _ => none
  ⟨s.log.length, sub, false, ops, Pull.restingAt s.log.length, true⟩

/-- Chunks kept aside, as one: the latest version seen among them, and whether the last of them ended a pull too early. -/
structure Stage where
  sub : List Nat
  clears : Bool
  ops : List Op
  next : Position
  seen : Nat
  ended : Bool

structure Mirror where
  rows : Device
  version : Option Nat
  /-- The buckets the rows are of. -/
  sub : List Nat
  stage : Option Stage

/-- The chunks kept aside for a subscription: those for another are dropped once a chunk for this one comes. -/
def Mirror.kept (m : Mirror) (sub : List Nat) : Option Stage := m.stage.filter fun g => decide (g.sub = sub)

/-- The rows chunks change: none, once they clear them. -/
def Mirror.under (m : Mirror) (clears : Bool) : Device := if clears then fun _ _ => none else m.rows

/-- The device with a chunk more. -/
def Mirror.take (m : Mirror) (c : Copy) : Mirror :=
  let all : Stage := match m.kept c.sub with
    | some g => ⟨c.sub, g.clears, g.ops ++ c.ops, c.next, max g.seen c.seen, c.done⟩
    | none => ⟨c.sub, c.clears, c.ops, c.next, c.seen, c.done⟩
  if c.done && decide (all.seen ≤ c.seen) then ⟨all.ops.foldl Device.apply (m.under all.clears), some c.seen, c.sub, none⟩
  else { m with stage := some all }

/-- The version the device asks a copy to be computed at or after, given the latest version it heard of. A copy computed before is not
cached for such a request. -/
def Mirror.floor (m : Mirror) (heard : Option Nat) : Option Nat :=
  match m.stage with
  | some g => if g.ended then some (max g.seen (heard.getD 0)) else none
  | none => heard.filter fun v => m.version.all (· < v)

end Cached
