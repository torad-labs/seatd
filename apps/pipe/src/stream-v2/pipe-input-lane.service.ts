import type { PipeAction } from "@seatd/protocol/pipe-actions.types";

/*
 * When the next message may go in. It waits for the program's word on the one before it, so that what a turn answers
 * is known. Where that word may never come, nobody is kept waiting for it.
 */

const NOTHING = new Uint8Array(0);

class InputLane {
  readonly owner: string;
  /** Whether the client speaks the program's own protocol. It queues for itself, so none of its messages waits here. */
  isNative: boolean;
  /** Whether the client has hung up. All it sent goes in, and then the end does. */
  isClientGone: boolean;
  /** Inputs the program never spoke of though a turn has ended since. Some programs never do. */
  readonly unanswered = new Set<string>();
  /** Messages of a native client as it wrote them, from when they are taken until they are written. */
  readonly native = new Map<string, Uint8Array>();
  constructor(owner: string) {
    this.owner = owner;
    this.isNative = false;
    this.isClientGone = false;
  }

  #isNativeInput({ kind, sender }: PipeAction): boolean {
    return this.isNative && kind === "input" && sender === this.owner;
  }

  /** Whether what comes after an action waits for the program's word on it. A setting is always waited for. */
  isHeldBy(action: PipeAction): boolean {
    if (action.kind !== "input" && action.kind !== "steer") {
      return true;
    }
    return !(this.#isNativeInput(action) || this.isClientGone || this.unanswered.has(action.id));
  }

  /** A native message that something else keeps waiting. It goes in now, and its action later writes nothing more. */
  overtake(id: string): Uint8Array | undefined {
    const line = this.native.get(id);
    if (line !== undefined) {
      this.native.set(id, NOTHING);
    }
    return line;
  }

  /** The native client's own bytes for an action, if it is one of its messages. */
  takeNative(action: PipeAction): Uint8Array | undefined {
    if (!this.#isNativeInput(action)) {
      return undefined;
    }
    const line = this.native.get(action.id);
    this.native.delete(action.id);
    return line;
  }
}

export { InputLane };
