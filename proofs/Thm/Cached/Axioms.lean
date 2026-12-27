import Thm.Cached.Rules

/-! What the rules of landing chunks from a cache rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Cached.right' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Cached.right

/-- info: 'Cached.never_back' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Cached.never_back

/-- info: 'Cached.push_right' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Cached.push_right

/-- info: 'Cached.lands_late' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Cached.lands_late

/-- info: 'Cached.floored' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Cached.floored
