import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournal } from "./pipe-journal.port.ts";

/**
 * What of stderr is held for a translator while the disk takes nothing. The program is held back by whoever reads its
 * stdout and not by this, so past it the oldest say is kept and the rest is left out, which the translator is told.
 */
const MAX_HELD_BYTES = 16_777_216;

/** Frames waiting for the translator, read back from the journal when their turn comes. */
class FrameRange {
  readonly first: number;
  last: number;
  /** Those the disk did not take, which are held here since nobody else has them for long. */
  readonly unsaved: PipeStreamV2Frame[] = [];
  #held = 0;
  constructor(first: number) {
    this.first = first;
    this.last = first;
  }

  hold(frame: PipeStreamV2Frame): void {
    if (frame.kind === "output" && frame.descriptor === "stderr") {
      this.#held += decodeOutputFrameBytes(frame).byteLength;
      if (this.#held > MAX_HELD_BYTES) {
        return;
      }
    }
    this.unsaved.push(frame);
  }

  /** Every frame of the range there still is, in order. */
  *framesIn(journal: Pick<PipeJournal, "from">): Generator<PipeStreamV2Frame, void> {
    const { first, last, unsaved } = this;
    let next = 0;
    for (const frame of journal.from(first)) {
      for (let held = unsaved[next]; held !== undefined && held.seq <= frame.seq; held = unsaved[next]) {
        next += 1;
        if (held.seq < frame.seq) {
          yield held;
        }
      }
      if (frame.seq > last) {
        return;
      }
      yield frame;
    }
    yield* unsaved.slice(next);
  }
}

export { FrameRange };
