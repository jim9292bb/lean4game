import Game
import GameServer.RunnerCheck

/-!
# scripts/sweep: every level's reference proof, as JSON

The `extract` step of `scripts/sweep/sweep.mjs` runs this file with the release's native `lean`, in
the game's source directory (`GameServer.RunnerCheck.referenceProof` reads each level's file
relative to it), with the game's compile tree on `LEAN_PATH`. It writes one JSON array to the file
`$SWEEP_LEVELS`: per level its game, world, number and module, and either `proof` (the tactic
block of its `Statement` as a player would type it, the text the games lane's reference-proof check
also runs) or `error` (why the proof cannot be taken out, e.g. a level with no `Statement`).
-/

open Lean Elab Command GameServer

#eval show CommandElabM Unit from do
  let some out ← IO.getEnv "SWEEP_LEVELS" | throwError "SWEEP_LEVELS is not set"
  let mut rows : Array Json := #[]
  for (gameId, game) in (gameExt.getState (← getEnv)).toArray do
    for (worldId, world) in game.worlds.nodes.toArray.qsort (·.1.toString < ·.1.toString) do
      for (n, level) in world.levels.toArray.qsort (·.1 < ·.1) do
        let levelId : LevelId := { game := gameId, world := worldId, level := n }
        let head : List (String × Json) := [("game", toJson gameId.toString),
          ("world", toJson worldId.toString), ("level", toJson n), ("module", toJson level.module.toString)]
        let tail : List (String × Json) := match ← RunnerCheck.referenceProof levelId level with
          | .ok proof => [("proof", toJson proof)]
          | .error why => [("error", toJson why)]
        rows := rows.push (Json.mkObj (head ++ tail))
  IO.FS.writeFile out (Json.pretty (Json.arr rows) ++ "\n")
  logInfo m!"sweep: {rows.size} levels written to {out}"
