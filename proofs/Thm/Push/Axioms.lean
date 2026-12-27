import Thm.Push.Rules

/-! What the rules of pushing to a connection rest on: Lean's own axioms alone, so no proof is left out. -/

/-- info: 'Push.complete' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Push.complete

/-- info: 'Push.nothing_lost' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Push.nothing_lost

/-- info: 'Push.never_back' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Push.never_back

/-- info: 'Push.no_hint' depends on axioms: [propext] -/
#guard_msgs in #print axioms Push.no_hint

/-- info: 'Push.lands' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Push.lands

/-- info: 'Push.told' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in #print axioms Push.told

/-- info: 'Push.caught_up' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in #print axioms Push.caught_up
