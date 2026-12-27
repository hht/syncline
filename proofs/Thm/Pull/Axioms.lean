import Thm.Pull.Rules

/-! What the rules of a chunked pull rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Pull.complete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.complete

/-- info: 'Pull.full' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.full

/-- info: 'Pull.onward' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.onward

/-- info: 'Pull.once' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.once

/-- info: 'Pull.ends' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.ends

/-- info: 'Pull.goes_on' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Pull.goes_on

/-- info: 'Pull.resting' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Pull.resting

/-- info: 'Pull.enough' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Pull.enough
