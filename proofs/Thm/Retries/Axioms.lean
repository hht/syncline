import Thm.Retries.Rules

/-! What the rules of a failing query rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Retries.alone' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Retries.alone

/-- info: 'Retries.error_not_early' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Retries.error_not_early

/-- info: 'Retries.error_not_late' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Retries.error_not_late

/-- info: 'Retries.error_at_last' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Retries.error_at_last

/-- info: 'Retries.follows' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Retries.follows

/-- info: 'Retries.again_fresh' depends on axioms: [propext] -/
#guard_msgs in #print axioms Retries.again_fresh

/-- info: 'Retries.ended_fresh' depends on axioms: [propext] -/
#guard_msgs in #print axioms Retries.ended_fresh
