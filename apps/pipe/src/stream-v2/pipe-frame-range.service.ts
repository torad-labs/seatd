import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournal } from "./pipe-journal.port.ts";

/** Frames waiting for the translator, read back from the journal when their turn comes. */
interface FrameRange {
  readonly first: number;
  last: number;
  /** Those the disk did not take, which are held here since nobody else has them for long. */
  readonly unsaved: PipeStreamV2Frame[];
}

function between(frames: readonly PipeStreamV2Frame[], from: number, to: number): PipeStreamV2Frame[] {
  return frames.filter(({ seq }) => seq >= from && seq < to);
}

function* framesOf(
  journal: PipeJournal,
  { first, last, unsaved }: FrameRange,
): Generator<PipeStreamV2Frame, void> {
  let next = first;
  for (const frame of journal.from(first)) {
    yield* between(unsaved, next, frame.seq);
    if (frame.seq > last) {
      return;
    }
    yield frame;
    next = frame.seq + 1;
  }
  yield* between(unsaved, next, last + 1);
}

export type { FrameRange };
export { framesOf };
