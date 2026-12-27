/-!
# How a pull is cut into chunks

A pull brings a device to what a space now shows it. A round scans the tables that entered sync since the device's version, and what the
device asked for besides, then walks the commit log to the head, sending each changed row as it now is. A chunk may end anywhere, the
space may be written to before the next, and the next resumes from the position alone.

Tables, keys, buckets, and values are numbers, keys in the order a scan reads them. A private space is one bucket everyone subscribes to.
Left out: columns that leave a table, and how positions are written to and read from cursors.
-/

namespace Pull

/-- What a commit records: a row it changed, with the buckets it was in before or after, or a table that left sync. -/
inductive Entry where
  | row (table key : Nat) (buckets : List Nat)
  | leave (table : Nat)
  deriving DecidableEq, Repr

structure Space where
  /-- Tables are numbered below `tables`, keys below `size`. -/
  tables : Nat
  size : Nat
  /-- A row's value and the buckets it is in. -/
  rows : Nat → Nat → Option (Nat × List Nat)
  synced : Nat → Bool
  /-- Whether a bucket can hold rows of a table. -/
  covers : Nat → Nat → Bool
  /-- The version at which a table last entered sync, or its rules changed. -/
  since : Nat → Nat
  /-- The commits, the first making version 1. -/
  log : List (List Entry)

/-- What a device subscribed to the buckets `bs` alone is shown at a row. -/
def Space.shown (s : Space) (bs : List Nat) (t k : Nat) : Option Nat :=
  if s.synced t then
    match s.rows t k with
    | some (v, own) => if own.any (bs.contains ·) then some v else none
    | none => none
  else none

/-- Keys after `after` up to `until_`, unbounded where none. -/
structure Range where
  after : Option Nat
  until_ : Option Nat
  deriving DecidableEq, Repr

def Range.holds (r : Range) (k : Nat) : Bool := r.after.all (· < k) && r.until_.all (k ≤ ·)

def Range.whole : Range := ⟨none, none⟩

inductive Op where
  | drop (table : Nat) (range : Range)
  | put (table key value : Nat)
  | del (table key : Nat)
  deriving DecidableEq, Repr

/-- The rows a device holds. -/
abbrev Device := Nat → Nat → Option Nat

def Device.apply (d : Device) : Op → Device
  | .drop t r => fun t' k => if t' = t ∧ r.holds k then none else d t' k
  | .put t k v => fun t' k' => if t' = t ∧ k' = k then some v else d t' k'
  | .del t k => fun t' k' => if t' = t ∧ k' = k then none else d t' k'

/-- A round: it scans the tables that entered after version `from_`, all if none, up to `to`. In the first round, `cleared` says the device
was cleared, `ranges` what it asked to have again, and `added` the buckets it was not subscribed to before. -/
structure Round where
  from_ : Option Nat
  to : Nat
  cleared : Bool
  ranges : Nat → Option Range
  added : List Nat

/-- Whether the round scans the whole of a table. -/
def Round.scans (r : Round) (s : Space) (t : Nat) : Bool := s.synced t && r.from_.all (· < s.since t) && decide (s.since t ≤ r.to)

/-- What a round scans of a table: the rows in `range` of the buckets `lanes`, one after another, dropping what the device holds there
first if `drop`; else it holds the rows of the buckets `held` already. -/
structure Region where
  range : Range
  lanes : List Nat
  drop : Bool
  held : List Nat

def region (s : Space) (sub : List Nat) (r : Round) (t : Nat) : Option Region :=
  if r.scans s t then some ⟨.whole, sub.filter (s.covers t), !r.cleared, []⟩
  else match r.ranges t with
    | some range =>
      if s.synced t then some ⟨range, sub.filter (s.covers t), !r.cleared, []⟩ else some ⟨.whole, [], !r.cleared, []⟩
    | none =>
      let lanes := r.added.filter (s.covers t)
      if s.synced t && !lanes.isEmpty then some ⟨.whole, lanes, false, sub.filter (!r.added.contains ·)⟩ else none

/-- Where a chunk resumes. While `scan` is there: the tables before its first are scanned; of that one nothing, or, given a bucket and a
key, the lanes of the buckets before and the keys before in the bucket's own. Then `skip` entries of the commit after version `at_`. -/
structure Position where
  round : Round
  scan : Option (Nat × Option (Nat × Nat))
  at_ : Nat
  skip : Nat

/-- Where the next pull goes on from once one ended at version `at_`. -/
def restingAt (at_ : Nat) : Position := ⟨⟨some at_, at_, false, fun _ => none, []⟩, none, at_, 0⟩

/-- The value of a row in the lane of a bucket, if the region holds it. -/
def hit (s : Space) (g : Region) (t b k : Nat) : Option Nat :=
  match s.rows t k with
  | some (v, own) => if own.contains b && g.range.holds k then some v else none
  | none => none

/-- The first key from `k` on with a row in the lane of a bucket. -/
def nextKey (s : Space) (g : Region) (t b k : Nat) : Option Nat :=
  (List.range s.size).find? fun k' => decide (k ≤ k') && (hit s g t b k').isSome

/-- The first row, as bucket and key, from key `k` of bucket `b` on. -/
def nextRow (s : Space) (g : Region) (t : Nat) (b k : Nat) : List Nat → Option (Nat × Nat)
  | [] => none
  | lane :: lanes =>
    if lane < b then nextRow s g t b k lanes
    else match nextKey s g t lane (if lane = b then k else 0) with
      | some k' => some (lane, k')
      | none => nextRow s g t b k lanes

/-- When a chunk ends: `stop n` once it took `n` steps, for the rows it read, which any step may add to, and once its operations have `chars` characters by `size`. -/
structure Cut where
  stop : Nat → Bool
  chars : Nat
  size : Op → Nat

/-- A chunk being built: its operations, first to last, the rows sent since their table was dropped, the steps and characters it took, and
whether it got anywhere yet, before which it never ends. -/
structure Chunk where
  ops : List Op
  sent : List (Nat × Nat)
  steps : Nat
  chars : Nat
  moved : Bool
  pos : Position

inductive Step where
  /-- The chunk goes on. -/
  | on (c : Chunk)
  /-- It ends, and the next resumes from its position. -/
  | stop (c : Chunk)
  /-- The device is at the head. -/
  | done (c : Chunk)

variable (s : Space) (sub : List Nat) (cut : Cut)

def Chunk.read (c : Chunk) : Bool := c.moved && cut.stop c.steps
def Chunk.full (c : Chunk) : Bool := c.moved && decide (cut.chars ≤ c.chars)

def Chunk.add (c : Chunk) (op : Op) : Chunk := { c with ops := c.ops ++ [op], chars := c.chars + cut.size op }

/-- Drops a range of a table, whose rows count as not sent again. -/
def Chunk.drop (c : Chunk) (t : Nat) (r : Range) : Chunk :=
  { c.add cut (.drop t r) with sent := c.sent.filter (·.1 ≠ t) }

/-- Sends a row as it now is, unless the chunk sent it. -/
def Chunk.give (c : Chunk) (t k : Nat) : Chunk :=
  if c.sent.contains (t, k) then c
  else { c.add cut (match s.shown sub t k with | some v => .put t k v | none => .del t k) with sent := (t, k) :: c.sent }

/-- The chunk a step further, its scan at `scan`. -/
def Chunk.scanTo (c : Chunk) (scan : Option (Nat × Option (Nat × Nat))) : Chunk :=
  { c with pos := { c.pos with scan }, steps := c.steps + 1 }

/-- One step of the scan, at table `t`: past it, or to its next row. -/
def scanStep (c : Chunk) (t : Nat) (at_ : Option (Nat × Nat)) : Step :=
  if s.tables ≤ t then .on (c.scanTo none)
  else match region s sub c.pos.round t with
    | none => .on (c.scanTo (some (t + 1, none)))
    | some g =>
      let (b, k) := at_.getD (0, 0)
      let spent := c.read cut || c.full cut
      let started := if at_.isNone && g.drop then c.drop cut t g.range else c
      match nextRow s g t b k g.lanes with
      | none => if at_.isNone && spent then .stop c else .on (started.scanTo (some (t + 1, none)))
      | some (b', k') =>
        if spent then .stop (if at_.isNone then c else c.scanTo (some (t, some (b', if b' = b then k else 0))))
        else .on { (started.give s sub cut t k').scanTo (some (t, some (b', k' + 1))) with moved := true }

/-- Whether the scan of the round makes an entry of `version` needless. -/
def skipped (r : Round) (t version : Nat) : Bool := r.scans s t && decide (version ≤ s.since t)

/-- The chunk past an entry of `version`, or none if it holds its characters and the entry sends something. -/
def entryStep (c : Chunk) (version : Nat) : Entry → Option Chunk
  | .leave t => if skipped s c.pos.round t version then some c else if c.full cut then none else some (c.drop cut t .whole)
  | .row t k buckets =>
    if skipped s c.pos.round t version || !s.synced t || c.sent.contains (t, k) || !buckets.any (sub.contains ·) then some c
    else if c.full cut then none
    else some (c.give s sub cut t k)

/-- One step of the walk along the log: past an entry, past a commit, or, at the head, to the end or another round. -/
def tailStep (c : Chunk) : Step :=
  match s.log[c.pos.at_]? with
  | none =>
    let next : Round := ⟨some c.pos.round.to, s.log.length, false, fun _ => none, []⟩
    if (List.range s.tables).any (next.scans s) then .stop { c with pos := ⟨next, some (0, none), s.log.length, 0⟩ } else .done c
  | some commit =>
    if c.read cut && (commit.isEmpty || decide (c.pos.skip < commit.length)) then .stop c
    else match commit[c.pos.skip]? with
      | none => .on { c with pos := { c.pos with at_ := c.pos.at_ + 1, skip := 0 }, moved := true, steps := c.steps + 1 }
      | some entry =>
        match entryStep s sub cut c (c.pos.at_ + 1) entry with
        | none => .stop c
        | some c' => .on { c' with pos := { c.pos with skip := c.pos.skip + 1 }, moved := true, steps := c.steps + 1 }

def step (c : Chunk) : Step :=
  match c.pos.scan with
  | some (t, at_) => scanStep s sub cut c t at_
  | none => tailStep s sub cut c

/-- Steps until the chunk ends, or `fuel` runs out, which ends it too. The flag says whether the device is at the head. -/
def steps : Nat → Chunk → Chunk × Bool
  | 0, c => (c, false)
  | fuel + 1, c =>
    match step s sub cut c with
    | .on c' => steps fuel c'
    | .stop c' => (c', false)
    | .done c' => (c', true)

/-- The chunk from a position, `before` characters of which are taken already, as by the operation clearing the device. -/
def chunk (fuel before : Nat) (p : Position) : Chunk × Bool := steps s sub cut fuel ⟨[], [], 0, before, false, p⟩

end Pull
