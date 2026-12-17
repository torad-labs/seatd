/**
 * From `hold()` on, the page's roster poll and what follows it on that connection are never sent, so no poll
 * reads a seat's removal while a held request still waits to use its pane's socket. The page closes first.
 */
class RosterHold {
  readonly #connections = new WeakSet<object>();
  readonly #state: { isHeld: boolean } = { isHeld: false };

  hold(): void {
    this.#state.isHeld = true;
  }

  /** Whether this connection waits, given whether the message it just sent is a roster poll. */
  waits(connection: object, isPoll: boolean): boolean {
    if (this.#state.isHeld && isPoll) {
      this.#connections.add(connection);
    }
    return this.#connections.has(connection);
  }
}

export { RosterHold };
