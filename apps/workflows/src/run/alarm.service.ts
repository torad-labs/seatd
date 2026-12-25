/** Rings once at the earliest time anybody has asked for since it last rang. */
class Alarm {
  readonly #ring: () => void;
  #due = Number.POSITIVE_INFINITY;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(ring: () => void) {
    this.#ring = ring;
  }

  /** Rings in `delay` ms at the latest. */
  within(delay: number): void {
    const due = performance.now() + delay;
    if (due >= this.#due) {
      return;
    }
    clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(() => {
      this.#due = Number.POSITIVE_INFINITY;
      this.#ring();
    }, delay);
  }

  /** Rings no more, whoever asks. */
  stop(): void {
    clearTimeout(this.#timer);
    this.#due = Number.NEGATIVE_INFINITY;
  }
}

export { Alarm };
