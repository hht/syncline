import Thm.Runs.Rules

/-! # Examples of runs, and an instance of each rule with a premise -/

namespace Runs.Examples

def put (key : Nat) (row : List (Nat × Nat)) : Change := ⟨true, key, row⟩
def patch (key : Nat) (row : List (Nat × Nat)) : Change := ⟨false, key, row⟩

/-- Client 7 makes row 1, patches it, then patches row 2. -/
def writes : List Write := [⟨7, 4, some [put 1 [(0, 5)]]⟩, ⟨7, 5, some [patch 1 [(0, 6), (1, 8)]]⟩, ⟨7, 6, some [patch 2 [(0, 9)]]⟩]

#guard run 10 writes = some (3, [put 1 [(0, 6), (1, 8)], patch 2 [(0, 9)]])
-- Room for one row
#guard run 1 writes = some (2, [put 1 [(0, 6), (1, 8)]])
-- A gap, another client, and a write that cannot join
#guard run 10 [⟨7, 4, some [put 1 []]⟩, ⟨7, 6, some []⟩] = none
#guard run 10 [⟨7, 4, some [put 1 []]⟩, ⟨8, 5, some []⟩] = none
#guard run 10 [⟨7, 4, some [put 1 []]⟩, ⟨7, 5, none⟩] = none
-- A put after a patch joins only if it gives every column patched
#guard run 10 [⟨7, 4, some [patch 1 [(0, 5)]]⟩, ⟨7, 5, some [put 1 [(1, 5)]]⟩] = none
#guard run 10 [⟨7, 4, some [patch 1 [(0, 5)]]⟩, ⟨7, 5, some [put 1 [(0, 6)]]⟩] = some (2, [put 1 [(0, 6)]])

theorem joins : run 10 writes = some (3, [put 1 [(0, 6), (1, 8)], patch 2 [(0, 9)]]) := by decide

example (db : Db) := same (fresh := fun _ => 0) joins db
example (db : Db) (k : Nat) := heard (fresh := fun _ => 0) joins db k
example (db : Db) (k : Nat) := no_more (fresh := fun _ => 0) joins db k (by decide)
-- A row changed and changed back, whose writes name it twice, and the run not at all
#guard wrote (fun _ => 0) (fun _ => some fun _ => 5) [patch 1 [(0, 6)], patch 1 [(0, 5)]] = [1, 1]
#guard wrote (fun _ => 0) (fun _ => some fun _ => 5) [patch 1 [(0, 5)]] = []
example := each_once joins
example := bounded joins
example := consecutive joins

end Runs.Examples
