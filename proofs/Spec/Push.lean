/-!
# What a broadcast shard pushes to one connection

A connection keeps the last version pushed to it and the version `through` which it holds every relevant change since. Both are its own,
so the shard may forget all else. `relevant i v` says whether version `v` of incarnation `i` changed anything the connection subscribes to.
-/

namespace Push

structure Pushed where
  incarnation : Nat
  last : Nat
  through : Nat
deriving Repr, DecidableEq

/-- Changes after `base` up to `version`; without `rows` it names only the version. -/
structure Round where
  incarnation : Nat
  base : Nat
  version : Nat
  rows : Bool
deriving Repr, DecidableEq

inductive Message where
  /-- The relevant changes `changes` after `base` up to `version`. -/
  | rows (incarnation base version : Nat) (changes : List Nat)
  /-- The version to pull to. -/
  | hint (incarnation version : Nat)
deriving Repr, DecidableEq

/-- Whether version `v` of incarnation `i` is past what the connection holds. -/
def news (p : Option Pushed) (i v : Nat) : Bool :=
  match p with
  | none => true
  | some p => p.incarnation != i || p.through < v

/-- Whether the round starts no later than the version the connection holds every relevant change through. -/
def joins (p : Pushed) (r : Round) : Bool := p.incarnation == r.incarnation && r.base ≤ p.through

/-- The relevant versions after `base` up to `version`. -/
def changes (relevant : Nat → Nat → Bool) (i base version : Nat) : List Nat :=
  (List.range (version + 1)).filter fun v => base < v && relevant i v

/-- A round pushed to a connection: the message sent, if any, and what the connection was pushed after it. -/
def push (relevant : Nat → Nat → Bool) (p : Option Pushed) (r : Round) : Option Message × Option Pushed :=
  if !news p r.incarnation r.version then (none, p)
  else
    let hinted := (some (.hint r.incarnation r.version), some ⟨r.incarnation, r.version, r.version⟩)
    match p with
    | none => hinted
    | some p =>
      if joins p r && r.rows then
        match changes relevant r.incarnation r.base r.version with
        | [] => (none, some { p with through := r.version })
        | c => (some (.rows r.incarnation p.last r.version c), some ⟨r.incarnation, r.version, r.version⟩)
      else hinted

/-- Catch-up of a connection whose device came with `cookie`, at version `v`, which the shared space `answered`, or else the shard knew. -/
def catchUp (p : Option Pushed) (cookie i v : Nat) (answered : Bool) : Option Message × Option Pushed :=
  if !news p i v then (none, p)
  else
    let message := if answered && p.isNone && cookie == v then .rows i v v [] else .hint i v
    (some message, some ⟨i, v, v⟩)

/-- Everything that makes the shard send to a connection. -/
inductive Event where
  | round (r : Round)
  | catchUp (cookie incarnation version : Nat) (answered : Bool)
deriving Repr

def step (relevant : Nat → Nat → Bool) (p : Option Pushed) : Event → Option Message × Option Pushed
  | .round r => push relevant p r
  | .catchUp c i v a => catchUp p c i v a

/-- The messages of a connection over its events, first to last. -/
def play (relevant : Nat → Nat → Bool) : Option Pushed → List Event → List Message
  | _, [] => []
  | p, e :: rest =>
    let (m, p') := step relevant p e
    m.toList ++ play relevant p' rest

/-- A device: its incarnation and cookie, and the versions whose changes it holds. -/
structure Device where
  incarnation : Nat
  cookie : Nat
  holds : Nat → Prop

/-- A device lands rows based at or before its cookie that go past it: a pull lands the latest version, past the last one pushed when nothing
relevant lies between. It leaves any other message, pulling to a version past its own. -/
def Device.land (d : Device) : Message → Device
  | .rows i base version c =>
    if d.incarnation = i ∧ base ≤ d.cookie ∧ d.cookie < version then { d with cookie := version, holds := fun v => d.holds v ∨ v ∈ c } else d
  | .hint .. => d

end Push
