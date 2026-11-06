import Lean
import GameServer.RpcHandlers
import GameServer.Options

/-!
# Checking `Runner` without a server

Tooling for the tests (`Test/RunnerGrouping.lean`) and the games lane's reference-proof check
(`scripts/games-manifest.mjs --grouping-check`, `wasm/build-from-source.sh`); nothing a game
imports. `view` elaborates a `Runner`
document the way the worker does (`IO.processCommands`, Lean's own command processor) on an
environment that is already loaded, and recomputes what `getProofState` (`RpcHandlers.lean`)
shows of it: per proof line the goals (pretty-printed) and their hints, every message, and the
completion verdict. `compareReferenceProofs` runs every level's reference proof with
`Runner`'s blocks forced on and off (`lean4game.runner.groupAbove`) and requires the same view.
-/

namespace GameServer.RunnerCheck

open Lean Elab Command Meta

/-- What a player sees of one proof, plus what shows that `Runner` grouped it. -/
structure View where
  /-- Per proof line (as `getProofState` lists them): the line, and the goals found at its end
  (`none`: no tactic info there), each pretty-printed with the texts of its hints. -/
  steps : Array (String × Option (Array (String × Array String)))
  /-- Every message of the document: severity, start, end, text. -/
  messages : Array (String × Position × Option Position × String)
  completed : Bool
  completedWithWarnings : Bool
  /-- `TacticInfo` nodes of tactic sequences (`tacticSeq1Indented`, `seq1`) with no position of
  their own: `Runner`'s blocks, and in both runs `Runner`'s own wrapper sequences and macros'.
  And `TacticInfo` nodes with a canonical position, the ones `goalsAt?` can answer with (blocks
  must add none). -/
  seqs : Nat
  canonical : Nat
  deriving BEq, Repr, Inhabited

/-- The positions `getProofState` asks `goalsAt?` about, with their lines: copied from
`RpcHandlers.lean` (`positionsWithSource`), where the proof starts on line 2. -/
def positionsWithSource (text : FileMap) : Array (String.Pos.Raw × String) := Id.run do
  let mut res := #[]
  for i in [0:text.positions.size] do
    let PROOF_START_LINE := 2
    if i < PROOF_START_LINE then continue
    if i == PROOF_START_LINE then
      res := res.push (text.positions[i]!, "")
    if i >= text.positions.size - 2 then continue
    let source : String :=
      Substring.Raw.toString ⟨text.source, text.positions[i]!, text.positions[i + 1]!⟩
    if source.trimAscii.isEmpty then continue
    res := res.push (text.positions[i + 1]!, source)
  return res

def severity : MessageSeverity → String
  | .information => "information" | .warning => "warning" | .error => "error"

/-- Elaborate `doc` (a `Runner` document: header line, then the `Runner` command, then the proof
from line 2) on `env`, with `lean4game.runner.groupAbove` set to `groupAbove`, and return what a
player sees of it. The header is parsed but not imported again: `env` must hold the game. -/
def view (env : Environment) (doc : String) (levelId : LevelId) (groupAbove : Nat) : IO View := do
  let inputCtx := Parser.mkInputContext doc "<runner>"
  let (_, parserState, msgs) ← Parser.parseHeader inputCtx
  let opts := lean4game.runner.groupAbove.set {} groupAbove
  let st ← IO.processCommands inputCtx parserState (Command.mkState env msgs opts)
  let text := inputCtx.fileMap
  -- only the `Runner` command has tactics, so all trees together answer as its own does
  let trees := st.commandState.infoState.trees.toList
  let messages ← st.commandState.messages.toArray.mapM fun m => do
    return (severity m.severity, m.pos, m.endPos, ← m.data.toString)
  let completedWithWarnings := !messages.any (·.1 == "error")
  let completed := completedWithWarnings && !messages.any (·.1 == "warning")
  let some level := (gameExt.getState env).get? levelId.game >>= (·.worlds.nodes.get? levelId.world)
      >>= (·.levels.get? levelId.level)
    | throw <| IO.userError s!"level {levelId} not found"
  let mut steps := #[]
  for (pos, source) in positionsWithSource text do
    match trees.flatMap (·.goalsAt? text pos) with
    | [] => steps := steps.push (source, none)
    | rs =>
      let mut goals := #[]
      for r in rs do
        let ti := r.tacticInfo
        let ci := { r.ctxInfo with mctx := if r.useAfter then ti.mctxAfter else ti.mctxBefore }
        for g in (if r.useAfter then ti.goalsAfter else ti.goalsBefore) do
          goals := goals.push (← ci.runMetaM {} do
            return (toString (← ppGoal g), (← findHints g level).map (·.text)))
      steps := steps.push (source, some goals)
  let isSeq (stx : Syntax) :=
    stx.isOfKind ``Lean.Parser.Tactic.tacticSeq1Indented || stx.isOfKind `Lean.Parser.Tactic.seq1
  let (seqs, canonical) := trees.foldl (init := (0, 0)) fun acc t =>
    t.foldInfo (init := acc) fun _ i (n, c) => match i with
      | .ofTacticInfo ti => match i.pos? with
        | some _ => (n, c + 1)
        | none => (n + if isSeq ti.stx then 1 else 0, c)
      | _ => (n, c)
  return { steps, messages, completed, completedWithWarnings, seqs, canonical }

/-- The first difference between what a player sees in `a` and in `b` (not counting `seqs` and
`canonical`). -/
def diff (a b : View) : Option String := Id.run do
  if a.steps.size != b.steps.size then
    return some s!"{a.steps.size} vs {b.steps.size} proof lines"
  for i in [0:a.steps.size] do
    if a.steps[i]! != b.steps[i]! then return some s!"step {i}: {repr a.steps[i]!} vs {repr b.steps[i]!}"
  if a.messages != b.messages then return some s!"messages: {repr a.messages} vs {repr b.messages}"
  if (a.completed, a.completedWithWarnings) != (b.completed, b.completedWithWarnings) then
    return some s!"completion: {(a.completed, a.completedWithWarnings)} vs {(b.completed, b.completedWithWarnings)}"
  return none

/-- A `Runner` document as the browser's worker gets it (`client/src/wasm/game-translation.ts`,
`wrapDocument`): one header line, `pre` (`RUNNER_PRELUDE` and the game's runner options) and the
`Runner` command on line 1, the proof from line 2. -/
def runnerDoc (levelId : LevelId) (proof : String) (difficulty : Nat := 0)
    (inventory : List String := []) (pre := "set_option Elab.async true ") : String :=
  s!"import Game import GameServer.Runner \n{pre}Runner {levelId.game.toString.quote} " ++
  s!"{levelId.world.toString.quote} {levelId.level} (difficulty := {difficulty}) " ++
  s!"(inventory := [{", ".intercalate (inventory.map (·.quote))}]) := by\n{proof}\n"

/-- `groupAbove` that groups no proof. -/
def never : Nat := 1000000

/-- A level's reference proof as a player would type it: the tactic block of its `Statement` in
the level's source file (`level.module`, relative to the working directory), without its `Hint`s
and `Branch`es, from column 0. A `Hint` or `Branch` on lines of its own goes with its lines; one
after a bullet's `·` goes with the space up to the next tactic, which takes its place. `.error why`
when the proof cannot be taken out that way. -/
def referenceProof (levelId : LevelId) (level : GameLevel) : CommandElabM (Except String String) := do
  if level.module.isAnonymous then return .error "the level names no module"
  let file := modToFilePath "." level.module "lean"
  let src ← try IO.FS.readFile file catch _ => return .error s!"cannot read {file}"
  -- parse the file in the level's scope (its `open`s and namespace), as `Runner` elaborates it
  let env0 ← getEnv
  let env ← withScope (fun _ => level.scope) do
    for od in level.scope.openDecls do
      if let .simple ns _ := od then activateScoped ns
    activateScoped level.scope.currNamespace
    getEnv
  setEnv env0
  let inputCtx := Parser.mkInputContext src file.toString
  let pmctx := { env, options := {}, currNamespace := level.scope.currNamespace,
                 openDecls := level.scope.openDecls : Parser.ParserModuleContext }
  let (_, ps, _) ← Parser.parseHeader inputCtx
  let mut ps := ps
  let mut world := Name.anonymous
  let mut lvl := 0
  let mut seq? : Option Syntax := none
  repeat
    let (stx, ps', _) := Parser.parseCommand inputCtx pmctx ps {}
    ps := ps'
    if stx.isOfKind ``Lean.Parser.Command.eoi then break
    let mut stx := stx
    while stx.isOfKind ``Lean.Parser.Command.in do stx := stx[2]  -- `set_option … in Statement …`
    if stx[0].isToken "World" then world := stx[1].isStrLit?.getD "" |>.toName
    if stx[0].isToken "Level" then lvl := stx[1].isNatLit?.getD 0
    if stx.getArgs.any (·.isToken "Statement") && world == levelId.world && lvl == levelId.level then
      seq? := stx.getArgs.back!.find? (·.isOfKind ``Lean.Parser.Term.byTactic) |>.map (·[1])
      break
  let some seq := seq? | return .error s!"no `Statement ... := by` for it in {file}"
  if seq.hasMissing then return .error "its proof does not parse here"
  let text := inputCtx.fileMap
  let (some start, some stop) := (seq.getPos?, seq.getTailPos?) | return .error "its proof has no position"
  let range (stx : Syntax) := (stx.getPos?.getD 0, stx.getTailPos?.getD 0)
  let mut hints := #[]
  let mut tokens : Array String.Pos.Raw := #[]
  for stx in seq.topDown do
    if stx.isOfKind `GameServer.Tactic.Hole || stx[0].isToken "Template" then
      return .error "its proof has `Template`/`Hole`"
    if stx.isOfKind `GameServer.Tactic.Hint || stx.isOfKind `GameServer.Tactic.Branch then
      hints := hints.push (range stx)
    if stx.isAtom || stx.isIdent then
      if let some p := stx.getPos? then tokens := tokens.push p
  let kept := tokens.filter fun p => !hints.any fun (a, b) => a ≤ p && p < b
  -- what to cut out of `src`
  let mut cuts := #[]
  for (p, q) in hints do
    let (lp, lq) := ((text.toPosition p).line, (text.toPosition q).line)
    let before := Substring.Raw.toString ⟨src, text.lineStart lp, p⟩
    let after := (Substring.Raw.toString ⟨src, q, text.lineStart (lq + 1)⟩).splitOn "--" |>.head!
    unless after.trimAscii.isEmpty do return .error "a tactic follows a `Hint`/`Branch` on its line"
    cuts := cuts.push <| if before.trimAscii.isEmpty then (text.lineStart lp, text.lineStart (lq + 1))
      else (p, (kept.filter (q ≤ ·)).foldl (fun m t => some (m.elim t (min t))) none
        |>.getD (text.lineStart (lq + 1)))
  -- the proof's lines without the cuts; on the first line, spaces up to the first tactic
  let finish := text.lineStart ((text.toPosition stop).line + 1)
  let mut out := ""
  let mut pos := text.lineStart (text.toPosition start).line
  for (a, b) in cuts.qsort (·.1 < ·.1) |>.push (finish, finish) do
    if pos < a then
      if pos < start then
        out := out.pushn ' ' (Substring.Raw.toString ⟨src, pos, start⟩).length
      out := out ++ Substring.Raw.toString ⟨src, max pos start, a⟩
    pos := max pos b
  let col := (text.toPosition start).column
  let lines := (out.splitOn "\n").filter (!·.trimAscii.isEmpty) |>.map fun line =>
    String.ofList (line.toList.drop (min col (line.toList.takeWhile (· == ' ')).length))
  return .ok ("\n".intercalate lines)

/-- For every level of every game in the environment: its reference proof (`referenceProof`)
checked by `Runner` at difficulty 0 with every proof in blocks (`groupAbove` 0) and with none.
The two must show the same (`diff`), and the grouped run must really have blocks, which add no
`TacticInfo` with a canonical position. Logs one line per level and a summary, with the levels
whose proof `referenceProof` cannot take out; throws on the first failure, or when no level was
compared. `pre` is what the browser puts before `Runner` (`RUNNER_PRELUDE` and the game's runner
options). -/
def compareReferenceProofs (pre : String := "set_option Elab.async true ") : CommandElabM Unit := do
  let env ← getEnv
  let mut same : Nat := 0
  let mut skipped : Array String := #[]
  for (gameId, game) in (gameExt.getState env).toArray do
    for (worldId, world) in game.worlds.nodes.toArray.qsort (·.1.toString < ·.1.toString) do
      for (n, level) in world.levels.toArray.qsort (·.1 < ·.1) do
        let levelId := { game := gameId, world := worldId, level := n }
        match ← referenceProof levelId level with
        | .error why => skipped := skipped.push s!"{worldId}/{n}: {why}"
        | .ok proof =>
          let doc := runnerDoc levelId proof (pre := pre)
          let g ← view env doc levelId 0
          let u ← view env doc levelId never
          if let some d := diff g u then
            throwError m!"{worldId}/{n}: grouped and ungrouped differ: {d}"
          unless g.seqs > u.seqs && g.canonical == u.canonical do
            throwError m!"{worldId}/{n}: not grouped as expected: sequence infos {g.seqs} grouped, \
              {u.seqs} ungrouped; infos with a position {g.canonical} grouped, {u.canonical} ungrouped"
          same := same + 1
          logInfo m!"{worldId}/{n}: same grouped and ungrouped ({g.steps.size} lines, \
            {g.messages.size} messages, completed {g.completed}, {g.seqs - u.seqs} blocks)"
  logInfo m!"reference proofs: {same} levels identical grouped and ungrouped; {skipped.size} \
    skipped{if skipped.isEmpty then "" else ": " ++ "; ".intercalate skipped.toList}"
  if same == 0 then throwError "no level compared"

end GameServer.RunnerCheck
