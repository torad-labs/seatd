import {
  FRAME_KIND_BYTES,
  FRAME_LENGTH_BYTES,
  MAX_HOLDER_FRAME_BYTES,
} from "@seatd/holder-protocol/holder-protocol";

import { CONTROL_TAG_BYTES } from "@seatd/host/control-channel";
import type { Logger } from "#kernel/logger.port.ts";

/*
 * How much may wait for a holder's socket (20-terminal-holder.md section 4), so a holder that is not reading holds up
 * the seats it serves and not this daemon's memory.
 */

/**
 * The most bytes queued for a holder whose socket is not taking them. A write that would pass it is refused and a
 * checkpoint is skipped, so a stalled holder holds up the seats it serves and not this daemon's memory. One frame
 * is always taken onto an empty queue, so a single write of the most a frame carries still goes.
 */
const MAX_UNSENT_BYTES: number = MAX_HOLDER_FRAME_BYTES;

/**
 * The most the small control frames (resize, signal, release, stop, wait) may queue past the limit. A holder that
 * lets that many pile up behind a full socket is not reading: the connection ends as lost and the reconnect begins.
 */
const MAX_CONTROL_OVERRUN_BYTES = 65_536;

/**
 * How a frame meets the limit on what waits for the socket. `bounded` frames carry the terminals' bytes or can be
 * done without (input, a checkpoint, a spawn, a wait): over the limit they are refused. `control` frames are small
 * and must not be lost (a resize, a signal, a release, a stop, the goodbye): they pass the limit by
 * a little, and a holder that lets more than that pile up is not reading, so the connection ends.
 */
type Admission = "bounded" | "control";

function isOverLimit(
  unsentBytes: number,
  frame: { readonly byteLength: number; readonly admission: Admission },
): boolean {
  const { byteLength, admission } = frame;
  const projected = unsentBytes + byteLength;
  if (admission === "control") {
    return projected > MAX_UNSENT_BYTES + MAX_CONTROL_OVERRUN_BYTES;
  }
  // An empty queue takes any one frame, so the limit never refuses what could go at once.
  return unsentBytes > 0 && projected > MAX_UNSENT_BYTES;
}

interface Backlog {
  readonly logger: Logger;
  readonly unsent: readonly Uint8Array[];
  readonly unsentBytes: number;
  isBacklogWarned: boolean;
}
function warnBacklog(session: Backlog, byteLength: number): void {
  if (session.isBacklogWarned) {
    return;
  }
  session.isBacklogWarned = true;
  session.logger.warn("the terminal holder is not taking frames: new input is refused until it reads", {
    queuedFrames: session.unsent.length,
    queuedBytes: session.unsentBytes,
    refusedBytes: byteLength,
    limit: MAX_UNSENT_BYTES,
  });
}

function proofLength(session: { readonly controller?: unknown }): number {
  if (session.controller === undefined) {
    return 0;
  }
  return CONTROL_TAG_BYTES + FRAME_KIND_BYTES + FRAME_LENGTH_BYTES;
}

export { type Admission, isOverLimit, MAX_UNSENT_BYTES, proofLength, warnBacklog };
