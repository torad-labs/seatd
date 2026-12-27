/** Steps one after the other, and never a whole turn as one of them. */
class Strand {
  /** Settles once every step so far is over. */
  tail: Promise<void> = Promise.resolve();
  /** Told each time nothing is under way any more. */
  onIdle: (() => void) | undefined;
  readonly #failed: (error: unknown) => void;
  constructor(failed: (error: unknown) => void) {
    this.#failed = failed;
  }

  run<T>(step: () => Promise<T>): Promise<T> {
    const next = this.tail.then(step);
    const tail = next
      .then(
        () => undefined,
        (error: unknown) => this.#failed(error),
      )
      .then(() => {
        if (this.tail === tail) {
          this.onIdle?.();
        }
      });
    this.tail = tail;
    return next;
  }
}

export { Strand };
