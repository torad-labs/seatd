import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import type { PipeAsk, PipeLineOut, PipeNotTaken, PipeOffer } from "./seat-pipe-input.types.ts";

/* Why nothing of a line a pipe seat's launcher was handed, or was to be, went into the seat's program. */

interface PinnedLine extends Pick<PipeLineOut, "isPinned"> {
  readonly target: PipeTarget | undefined;
}

/** Its sender may offer the line again, to the program that took over when it goes on with the same conversation. */
const PROGRAM_REPLACED: PipeNotTaken = {
  kind: "notTaken",
  reason: "the program the line was for was replaced before the line went in",
  wait: "launcher-busy",
};

const PROCESS_ENDED: PipeNotTaken = {
  kind: "notTaken",
  reason: "the seat's process ended before its launcher took the line",
};

/** What became of a line the seat gives up on: one the launcher was handed may have gone in, for all seatd knows. */
function discardedAs(
  line: { readonly isHanded: boolean },
  notTaken: PipeNotTaken,
): Exclude<PipeOffer, { readonly kind: "written" }> {
  if (line.isHanded) {
    return { kind: "takenUnconfirmed" };
  }
  return notTaken;
}

/** Whether `ask` comes from another program than the one the line is pinned to. */
function isForAnother(line: PinnedLine, ask: PipeAsk): boolean {
  return line.isPinned === true && !samePipeTarget(line.target, ask);
}

/**
 * A line the launcher wrote nothing of: handed back with its reason, or left when the program it was pinned to was
 * replaced first, which the ask shows by naming another one, or when its program's input closed.
 */
function unwrittenOf(line: PinnedLine, ask: PipeAsk): PipeNotTaken {
  if (ask.unwrittenReason !== undefined) {
    return { kind: "notTaken", reason: ask.unwrittenReason, isHandedBack: true, wait: "launcher-busy" };
  }
  if (isForAnother(line, ask)) {
    return PROGRAM_REPLACED;
  }
  return { kind: "notTaken", reason: "the program's input closed before the line went in" };
}

export { discardedAs, isForAnother, PROCESS_ENDED, PROGRAM_REPLACED, unwrittenOf };
