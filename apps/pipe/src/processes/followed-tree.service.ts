import type { ProcessEvent } from "@seatd/host/process-events.port";

/** One process followed, and all that is known to be below it. */
class FollowedTree {
  readonly #hear: (event: ProcessEvent) => void;
  readonly #below: Set<number>;

  constructor(root: number, hear: (event: ProcessEvent) => void) {
    this.#hear = hear;
    this.#below = new Set([root]);
  }

  tell(event: ProcessEvent): void {
    if (event.kind === "started") {
      if (this.#below.has(event.parent) && !this.#below.has(event.pid)) {
        this.#below.add(event.pid);
        this.#hear(event);
      }
      return;
    }
    if (this.#below.has(event.pid)) {
      if (event.kind === "exited") {
        this.#below.delete(event.pid);
      }
      this.#hear(event);
    }
  }
}

export { FollowedTree };
