/** Which replies to the pane's proof-state requests are shown.
 *
 * The server answers out of order under load, so a reply to a request for an
 * earlier text, or an older reply after a newer one, is left out. While a
 * level has no state yet the pane asks again every few seconds: that is a
 * question about the same text, so it must not make the replies still on
 * their way useless. When it did, a saved proof whose state takes Lean longer
 * than those seconds (LinearIndependenceSpanWorld 9 of the Linear Algebra
 * Game: 4 to 8 s) was never shown, or only when one reply happened to be fast.
 *
 * The reply to the newest request is always shown: wasm/game-translation.ts
 * (noteProofState) releases the earlier states' references when it arrives. */
export class ProofRequests {
  private last = 0
  /** the newest request that was not a repetition */
  private first = 0
  private shown = 0

  /** A new request's number; `again` = the same question as the one before. */
  ask(again: boolean): number {
    this.last += 1
    if (!again) this.first = this.last
    return this.last
  }

  /** Whether to show the state that came for request `n`. */
  show(n: number): boolean {
    if (n < this.first || n < this.shown) return false
    this.shown = n
    return true
  }
}
