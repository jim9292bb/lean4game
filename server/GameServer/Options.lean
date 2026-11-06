import Lean

/-! This document contains custom options available in the game. -/

/-- Let `MakeGame` print the reasons why the worlds depend on each other. -/
register_option lean4game.showDependencyReasons : Bool := {
  defValue := false
  descr := "show reasons for calculated world dependencies."
}

/-- Let `MakeGame` print the reasons why the worlds depend on each other.

Note: currently unused in favour of setting `set_option trace.debug true`. -/
register_option lean4game.verbose : Bool := {
  defValue := false
  descr := "display more info messages to help developing the game."
}

/-- Internal, for tests and the per-bake check (`GameServer.RunnerCheck`): `Runner` elaborates a
proof whose kept top-level tactics number more than this in blocks of 20 (`Runner.lean`,
`groupTactics`). 0 groups every proof; a large value groups none. Games and players never set it:
`Runner` reads it from the document's options, before it switches to the level's scope. -/
register_option lean4game.runner.groupAbove : Nat := {
  defValue := 40
  descr := "internal: Runner groups the top-level tactics of a longer proof into blocks of 20"
}
