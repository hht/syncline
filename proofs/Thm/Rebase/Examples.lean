import Thm.Rebase.Writes

/-! # Examples of a device's own writes, and an instance of each rule with a premise -/

namespace Rebase.Examples

/-- Table 1 refers to table 0 in its first column; each has rows 0 and 1. -/
def S : Schema := ⟨[(0, 0), (0, 1), (1, 0), (1, 1)], fun _ => 2, [⟨1, 0, 0⟩]⟩

def rows (db : Db) : List (Key × Row) := S.keys.filterMap fun k => (db k).map fun row => (k, row)

/-- The cloud's rows: row 0 of table 0, and row 0 of table 1 referring to it. -/
def base : Db := [Op.put (0, 0) [5, 6], .put (1, 0) [1, 7]].foldl Db.apply fun _ => none

def first : Device := ⟨base, [], false⟩

/-- Rows with one set, as a statement of the app leaves them. -/
def set (db : Db) (key : Key) (row : Row) : Db := db.apply (.put key row)

/-- The app changes a column of the first row, then makes another row referring to it. -/
def wrote : Device :=
  let one := (first.wrote S 1 1 (set base (0, 0) [8, 6])).getD first
  (one.wrote S 1 2 (set one.rows (1, 1) [1, 0])).getD one

def after (d : Device) (ops : List Op) (confirmed : Nat) : List (Key × Row) × List (Nat × Nat) × Bool :=
  let d := d.land S false ops fun _ => confirmed
  (rows d.rows, d.pending.map fun p => (p.id, p.record.length), d.asks)

/-- Row 0 of table 0 changed behind the device's back. -/
def spoiled : Device := { wrote with rows := set wrote.rows (0, 0) [3, 6] }

#guard rows wrote.rows = [((0, 0), [8, 6]), ((1, 0), [1, 7]), ((1, 1), [1, 0])]
#guard wrote.pending.map (·.changes) = [[.patch (0, 0) [(0, 8)]], [.put (1, 1) [(0, 1), (1, 0)]]]
-- Another device changed the other column: both changes show
#guard after wrote [.put (0, 0) [5, 9]] 0 = ([((0, 0), [8, 9]), ((1, 0), [1, 7]), ((1, 1), [1, 0])], [(1, 1), (2, 1)], false)
-- The first write confirmed, with what it came to
#guard after wrote [.put (0, 0) [8, 6]] 1 = ([((0, 0), [8, 6]), ((1, 0), [1, 7]), ((1, 1), [1, 0])], [(2, 1)], false)
-- The row both refer to deleted: neither changes anything, and both stay pending
#guard after wrote [.del (1, 0), .del (0, 0)] 0 = ([], [(1, 0), (2, 0)], false)
-- A deletion takes the rows that refer to its row with it, and a write referring to no row is refused
#guard (write S base [.del (0, 0)]).map rows = some []
#guard (write S base [.put (1, 1) [(0, 2)]]).isNone
-- A write that does not come undone: all stays, and the device asks for every row, which mend it
#guard after spoiled [.put (1, 0) [1, 9]] 0 = ([((0, 0), [3, 6]), ((1, 0), [1, 7]), ((1, 1), [1, 0])], [(1, 1), (2, 1)], true)
#guard after spoiled [.clear, .put (0, 0) [5, 6]] 0 = ([((0, 0), [8, 6]), ((1, 1), [1, 0])], [(1, 1), (2, 1)], false)
-- Nothing landing undoes nothing
#guard after spoiled [] 0 = ([((0, 0), [3, 6]), ((1, 0), [1, 7]), ((1, 1), [1, 0])], [(1, 1), (2, 1)], false)

theorem right : Shows S base first := ⟨by simp [first], rfl⟩

example : first.rows = base := settles right rfl
example (d : Device) (h : Reached S base d) (same : d.pending = []) : d.rows = first.rows := alike (shows h) right (by rw [same]; rfl)
example (d : Device) (body : Db) (h : first.wrote S 1 1 body = some d) := writes_kept h
example := kept (S := S) first false [.del (0, 0)] fun _ => 0
example := lands right false [.del (0, 0)] fun _ => 0
example (h : spoiled.take S false [.del (0, 0)] (fun _ => 0) = none) := asks h
example := mends (S := S) (d := first) (by simp [first]) (ops := [.clear, .put (0, 0) [5, 6]]) rfl false (fun _ => 0) base
example := discards right
example (after : Db) (h : write S base [.put (1, 1) [(0, 1)]] = some after) :=
  refers h (c := .put (1, 1) [(0, 1)]) (by simp) (fun _ => nofun)
example (after : Db) (h : write S base [.del (0, 0)] = some after) := deletes h (1, 0)
example : Falls S (made S base [.del (0, 0)]) [(0, 0)] (1, 0) := .refers (p := (0, 0)) (by decide) (by decide) (.named (by decide))
example (body : Db) (wide : Wide S base) (wide' : Wide S body) := recorded (by decide) wide wide' (k := (0, 0)) (by decide)

end Rebase.Examples
