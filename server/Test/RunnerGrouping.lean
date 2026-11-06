import GameServer
import GameServer.RunnerCheck

/-!
`Runner`'s blocks (`Runner.lean`, `groupTactics`): a long proof is elaborated in blocks of 20
top-level tactics above 40, and the player must see exactly what they saw without blocks. Each
check elaborates one `Runner` document twice, with the default threshold and with no blocks, and
compares what `getProofState` would show (`GameServer.RunnerCheck.view`): every proof line's goals
and hints, every message, the completion verdict. It also counts the blocks, so a broken option
read cannot make it compare an ungrouped run with another.

The trees lane runs it after GameServer compiles (`wasm/build-from-source.sh`; `--lanes trees` runs
it again, or the `docker run` line it prints for this file). It needs no Mathlib, `LEAN_PATH` with
GameServer and its dependencies (`wasm/out/trees/lib-tree-gamebase`), and a working directory of
its own: it writes `.lake/gamedata/level__W__1.json` there, which `Runner` reads. It passes when
`lean` exits 0: every `#guard_msgs` matches and nothing throws.
-/

open Lean Elab Command GameServer RunnerCheck

Game "RunnerGrouping"
World "W"
Level 1

Statement (a b c : Nat) (p : Nat → Prop) (h0 : p 0) (hs : ∀ n, p n → p (n + 1))
    (ht : ∀ x y z : Nat, x ≤ y → y ≤ z → x ≤ z) (hab : a ≤ b) (hbc : b ≤ c) : a ≤ c ∧ p 100 := by
  Hint "Split the conjunction."
  constructor
  · Hint "Go through some number."
    apply ht
    exact hab
    exact hbc
  Hint "Count down with {hs}."
  repeat apply hs
  exact h0

/-- `Runner` reads the level's inventory from the game data; this is all of it it needs. -/
def levelId : LevelId := { game := `RunnerGrouping, world := `W, level := 1 }

#eval show CommandElabM Unit from do
  let some level ← getLevel? levelId | throwError "no level"
  IO.FS.createDirAll GameData.gameDataPath
  IO.FS.writeFile (GameData.gameDataPath / GameData.levelFileName levelId.world levelId.level)
    (toString (toJson (level.toInfo (← getEnv))))

/-- `n` lines of `apply hs`, each taking the goal `p (k + 1)` to `p k`. -/
def steps (n : Nat) : List String := List.replicate n "apply hs"

/-- A flat proof of `n` top-level tactics (2 ≤ n): the first conjunct in one step, then
`apply hs`. -/
def flat (n : Nat) : List String := ["constructor", "exact ht a b c hab hbc"] ++ steps (n - 2)

/-- A valid proof with 103 top-level tactics, each line with its own goal: a bullet (3 nested
tactics, not grouped), a `have`, a comment line, two tactics on one line separated by `;`, a goal
with a metavariable (`?y`). -/
def longProof : List String :=
  ["constructor", "· apply ht", "  exact hab", "  exact hbc", "have h1 : p 1 := hs 0 h0"] ++
  steps 48 ++ ["-- halfway", "apply hs; apply hs"] ++ steps 49 ++ ["exact h1"]

/-- `longProof` with its line `i` (from 0) replaced by `t`. -/
def replaced (i : Nat) (t : String) : List String := longProof.set i t

def doc (lines : List String) (difficulty := 0) (inventory : List String := []) : String :=
  runnerDoc levelId ("\n".intercalate lines) difficulty inventory

/-- Elaborate `d` with the default threshold and with no blocks; they must show the same, and the
default run must have `blocks` more sequence infos with no position (`View.seqs`) and no more infos
with a canonical position (a block must have none). Returns the default run. -/
def same (d : String) (blocks : Nat) : CommandElabM View := do
  let g ← view (← getEnv) d levelId (lean4game.runner.groupAbove.defValue)
  let u ← view (← getEnv) d levelId never
  if let some why := diff g u then throwError m!"grouped and ungrouped differ: {why}"
  unless g.seqs == u.seqs + blocks && g.canonical == u.canonical do
    throwError m!"expected {blocks} blocks: sequence infos {g.seqs} grouped, {u.seqs} ungrouped; \
      infos with a position {g.canonical} grouped, {u.canonical} ungrouped"
  return g

/-- Counts, and the proof lines (from 1) of the errors. -/
def summary (v : View) : String :=
  let errors := v.messages.filter (·.1 == "error") |>.map (·.2.1.line - 2)
  let goals := v.steps.filter (·.2.isSome) |>.size
  let hints := v.steps.foldl (fun n s => n + (s.2.getD #[]).foldl (fun m g => m + g.2.size) 0) 0
  s!"{v.steps.size} steps, {goals} with goals, {hints} hints, completed {v.completed}, errors on lines {errors}"

/-! Test 1: a long proof, grouped by default (103 top-level tactics: 6 blocks), against no blocks. -/

/-- info: valid: 106 steps, 106 with goals, 5 hints, completed true, errors on lines #[] -/
#guard_msgs in
#eval show CommandElabM Unit from do
  logInfo s!"valid: {summary (← same (doc longProof) 6)}"

/- A wrong step in the middle (top level, line 31, in the second block): Lean stops there, so only
two blocks run; past it, the goals shown are those at the failure, from the player's whole
sequence (`groupSeq`). -/
/-- info: wrong step: 106 steps, 106 with goals, 5 hints, completed false, errors on lines #[31] -/
#guard_msgs in
#eval show CommandElabM Unit from do
  logInfo s!"wrong step: {summary (← same (doc (replaced 30 "exact h1")) 2)}"

/- A wrong step inside the bullet: the bullet reports it and the proof goes on. -/
/--
info: wrong step in a bullet: 106 steps, 106 with goals, 5 hints, completed false, errors on lines #[4]
-/
#guard_msgs in
#eval show CommandElabM Unit from do
  logInfo s!"wrong step in a bullet: {summary (← same (doc (replaced 3 "  exact hab")) 6)}"

/- The whole proof in `{ }` (Lean's `tacticSeqBracketed`): its 103 tactics in blocks inside the
braces, which still close the goals at `}`. -/
/-- info: in braces: 108 steps, 108 with goals, 6 hints, completed true, errors on lines #[] -/
#guard_msgs in
#eval show CommandElabM Unit from do
  logInfo s!"in braces: {summary (← same (doc (["{"] ++ longProof.map ("  " ++ ·) ++ ["}"])) 6)}"

/- Difficulty 2 with a tactic the game does not have at line 61 (top-level tactic 59): the
difficulty-2 cut keeps 58 tactics (3 blocks) and `done` moves to it. -/
/-- info: difficulty 2, cut: 106 steps, 61 with goals, 5 hints, completed false, errors on lines #[61, 61] -/
#guard_msgs in
#eval show CommandElabM Unit from do
  let d := doc (replaced 60 "simp") (difficulty := 2) (inventory := ["constructor", "apply", "exact", "have"])
  logInfo s!"difficulty 2, cut: {summary (← same d 3)}"

/- The cut in a flat proof of 50 tactics, at tactic 1, 11, 41 and 42: blocks only when the cut
keeps more than 40 (`k`), however long the proof is. -/
/--
info: cut at 1: 51 steps, 50 with goals, 50 hints, completed false, errors on lines #[1, 1]
cut at 11: 51 steps, 11 with goals, 4 hints, completed false, errors on lines #[11, 11]
cut at 41: 51 steps, 41 with goals, 4 hints, completed false, errors on lines #[41, 41]
cut at 42: 51 steps, 42 with goals, 4 hints, completed false, errors on lines #[42, 42]
-/
#guard_msgs in
#eval show CommandElabM Unit from do
  let mut out := #[]
  for (i, blocks) in [(1, 0), (11, 0), (41, 0), (42, 3)] do
    let d := doc ((flat 50).set (i - 1) "simp") (difficulty := 2)
      (inventory := ["constructor", "apply", "exact"])
    out := out.push s!"cut at {i}: {summary (← same d blocks)}"
  logInfo ("\n".intercalate out.toList)

/- `;` on block boundaries: top-level tactics 20 and 21 on one line, and 40 and 41 (60 in all, 3
blocks). Each `;` keeps its own `TacticInfo` (`same` counts the infos with a position). -/
/--
info: semicolons: 59 steps, 59 with goals, 4 hints, completed false, errors on lines #[58]
-/
#guard_msgs in
#eval show CommandElabM Unit from do
  let d := doc (flat 19 ++ ["apply hs; apply hs"] ++ steps 18 ++ ["apply hs; apply hs"] ++ steps 19)
  logInfo s!"semicolons: {summary (← same d 3)}"

/- A bullet of 86 tactics in a proof of 41 top-level tactics: 3 blocks at the top level, none in
the bullet. -/
/--
info: long bullet: 127 steps, 127 with goals, 4 hints, completed true, errors on lines #[]
-/
#guard_msgs in
#eval show CommandElabM Unit from do
  let d := doc (flat 17 ++ ["· apply hs"] ++ (steps 84).map ("  " ++ ·) ++ ["  exact h0"] ++
    List.replicate 23 "skip")
  logInfo s!"long bullet: {summary (← same d 3)}"

/-! Test 2: the switch. 40 top-level tactics: no blocks, the same code path as before. 41: three
blocks (20, 20, 1), and the same as without them. Lines 1-40 show the same in both. -/

/-- The steps and the messages on lines 1-40 of the proof (document lines 3-42, from 1), without
the "unsolved goals" of the final `done`, which no player sees (`filterUnsolvedGoal`). -/
def first40 (v : View) := (v.steps.extract 0 41, v.messages.filter fun (_, p, e, t) =>
  p.line ≤ 42 && !(t.startsWith "unsolved goals" && e == some p))

/--
info: 40: 41 steps, 41 with goals, 4 hints, completed false, errors on lines #[40]
41: 42 steps, 42 with goals, 4 hints, completed false, errors on lines #[41]
-/
#guard_msgs in
#eval show CommandElabM Unit from do
  let v40 ← same (doc (flat 40)) 0
  let v41 ← same (doc (flat 41)) 3
  unless first40 v40 == first40 v41 do
    throwError m!"lines 1-40 differ between 40 and 41 tactics: {repr (first40 v40)} vs {repr (first40 v41)}"
  logInfo s!"40: {summary v40}\n41: {summary v41}"
