import Thm.Runs.Rules

/-! What the rules of joining pushed writes rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Runs.same' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.same

/-- info: 'Runs.heard' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.heard

/-- info: 'Runs.no_more' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.no_more

/-- info: 'Runs.each_once' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.each_once

/-- info: 'Runs.bounded' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.bounded

/-- info: 'Runs.consecutive' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Runs.consecutive
