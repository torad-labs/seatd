import { decodeOutputFrameBytes } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournal } from "./pipe-journal.port.ts";

/**
 * What is held for a translator of all but the program's stdout. That is held back by whoever reads it, and the rest
 * by nobody, so past this the oldest are kept and the others left out, which the translator is told.
 */
const MAX_HELD_BYTES = 16_777_216;
/** Roughly what a frame takes besides its text. */
const FRAME_BYTES = 512;

function isStdout(frame: PipeStreamV2Frame): boolean {
  return frame.kind === "output" && frame.descriptor === "stdout";
}

function sizeOf(frame: PipeStreamV2Frame): number {
  if (frame.kind === "output") {
    return FRAME_BYTES + decodeOutputFrameBytes(frame).byteLength;
  }
  if (frame.kind === "fact" || frame.kind === "action") {
    return FRAME_BYTES + JSON.stringify(frame).length;
  }
  return FRAME_BYTES;
}

/** Frames waiting for the translator, read back from the journal when their turn comes. */
class FrameRange {
  readonly first: number;
  last: number;
  /** Those held here: what the disk did not take, and stdout always, which is not to depend on how much disk there is. */
  readonly held: PipeStreamV2Frame[] = [];
  #heldBytes = 0;
  constructor(first: number) {
    this.first = first;
    this.last = first;
  }

  add(frame: PipeStreamV2Frame, isSaved: boolean): void {
    this.last = frame.seq;
    if (isStdout(frame)) {
      this.held.push(frame);
    } else if (!isSaved) {
      this.#heldBytes += sizeOf(frame);
      if (this.#heldBytes <= MAX_HELD_BYTES) {
        this.held.push(frame);
      }
    }
  }

  /** Every frame of the range there still is, in order. */
  *framesIn(journal: Pick<PipeJournal, "from">): Generator<PipeStreamV2Frame, void> {
    const { first, last, held } = this;
    let next = 0;
    for (const frame of journal.from(first)) {
      for (let own = held[next]; own !== undefined && own.seq <= frame.seq; own = held[next]) {
        next += 1;
        if (own.seq < frame.seq) {
          yield own;
        }
      }
      if (frame.seq > last) {
        return;
      }
      yield frame;
    }
    yield* held.slice(next);
  }
}

export { FrameRange };
