import Thm.Schedule.Resets

/-! What the rules of when tasks run rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Schedule.goes' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.goes

/-- info: 'Schedule.asked' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.asked

/-- info: 'Schedule.leased_by' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.leased_by

/-- info: 'Schedule.begins' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.begins

/-- info: 'Schedule.fewer' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.fewer

/-- info: 'Schedule.wakes' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.wakes

/-- info: 'Schedule.not_early' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.not_early

/-- info: 'Schedule.fails' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.fails

/-- info: 'Schedule.doubles' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Schedule.doubles

/-- info: 'Schedule.three_a_day' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Schedule.three_a_day
