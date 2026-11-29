/** Local reflow invalidates coordinates until an acknowledged grid's own paint completes. */
export class BrowserMouseGeometry {
  #generation = 0;
  #acknowledged = -1;
  #canForward = false;

  invalidate(): void {
    this.#generation += 1;
    this.#canForward = false;
  }

  prepareReply(): () => void {
    const generation = this.#generation;
    return (): void => {
      this.#acknowledged = generation;
    };
  }

  get paintGeneration(): number {
    return this.#acknowledged;
  }

  completePaint(generation: number): void {
    if (generation === this.#generation) {
      this.#canForward = true;
    }
  }

  get canForward(): boolean {
    return this.#canForward;
  }
}
