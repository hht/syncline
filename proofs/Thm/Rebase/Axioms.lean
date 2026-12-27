import Thm.Rebase.Writes

/-! What the rules of a device's own writes rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Rebase.shows' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Rebase.shows

/-- info: 'Rebase.settles' depends on axioms: [propext] -/
#guard_msgs in #print axioms Rebase.settles

/-- info: 'Rebase.alike' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Rebase.alike

/-- info: 'Rebase.kept' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Rebase.kept

/-- info: 'Rebase.writes_kept' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Rebase.writes_kept

/-- info: 'Rebase.lands' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Rebase.lands

/-- info: 'Rebase.asks' depends on axioms: [propext] -/
#guard_msgs in #print axioms Rebase.asks

/-- info: 'Rebase.mends' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Rebase.mends

/-- info: 'Rebase.discards' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Rebase.discards

/-- info: 'Rebase.discards_all' depends on axioms: [propext] -/
#guard_msgs in #print axioms Rebase.discards_all

/-- info: 'Rebase.recorded' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Rebase.recorded

/-- info: 'Rebase.refers' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Rebase.refers

/-- info: 'Rebase.deletes' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Rebase.deletes
