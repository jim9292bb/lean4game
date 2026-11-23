/** Should a completed level move the keyboard focus to the chat's Next (or
 * Home) button? Upstream's autofocus (#340) does so on every change of
 * `proof.completed` to true. In editor mode that also happens while the player
 * types in the proof editor (an edit that breaks a solved proof and a later
 * one that restores it), so their next keys leave the editor and an Enter
 * meant as a newline opens the next level.
 *
 * The rule: focus Next unless the game is in editor mode and the keyboard is
 * in the proof editor (`.codeview`, editor mode's Monaco). Typewriter mode
 * keeps upstream's behaviour (its input goes away on completion, and Enter
 * then opens the next level), as does a completion with the focus anywhere
 * else, e.g. on the page body after a reload of a completed level. */
export function shouldFocusNext(activeElement: Element | null, typewriterMode: boolean): boolean {
  return typewriterMode || !activeElement?.closest('.codeview')
}
