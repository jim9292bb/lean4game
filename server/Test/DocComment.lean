import GameServer

/-!
The game commands' doc comments (`TacticDoc`, `TheoremDoc`, `DefinitionDoc`, `LemmaDoc` and
`Statement`) are read by `parseDocComment!` (`GameServer/Helpers.lean`) from the comment's syntax,
whose shape Lean changes now and then. Lean 4.36 split the body into a node holding the text atom
and the closing delimiter's atom; the reader written for the old single atom returned "" for every
comment, with no message, so every game showed Lean's docstrings (or "(missing)") instead of its
own documentation, and every level lost its statement text.

The trees lane runs this file after GameServer compiles (`wasm/build-from-source.sh`), in the
same working directory as `RunnerGrouping.lean`; it needs no Mathlib. It passes when `lean` exits
0: every `#guard_msgs` matches and nothing throws.
-/

open Lean Elab Command GameServer

elab "#doc_text " doc:docComment : command => do
  logInfo m!"{repr (← parseDocComment! (some doc))}"

/-- info: "`rw` rewrites, *once*.\n\nA second paragraph." -/
#guard_msgs in
#doc_text /-- `rw` rewrites, *once*.

A second paragraph.
  -/

Game "DocComment"
World "W"
Level 1

/-- The game's own text for `rfl`. -/
TacticDoc rfl

/-- info: "The game's own text for `rfl`." -/
#guard_msgs in
#eval show CommandElabM Unit from do
  let some t ← getInventoryTemplate? `rfl .Tactic | throwError "TacticDoc rfl added no template"
  logInfo m!"{repr t.content}"
