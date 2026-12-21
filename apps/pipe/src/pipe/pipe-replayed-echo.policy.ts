import {
  type AnonymousInput,
  type InputKey,
  isOwnFrame,
  parsedSeatLine,
  type SeatFrame,
  signatureOf,
} from "./pipe-open-turn.policy.ts";

/*
 * What a user line a program writes is an echo of, read from the already-decoded whole frame. An echo is a message
 * the program shows, taken now or long ago. The turn watch remembers echoes for the launch
 * (`pipe-open-turn-ledger.service.ts`), and one it has seen before is history, so what is read here has to be exactly
 * what a JSON reader takes the line to say. A line that is not complete JSON, or is not the seat's own user line (a
 * subagent's, or another type by the last `type` it names), is an echo of nothing and pays for no queued message.
 */

/** Whether the decoded line is the seat's own top-level user line, and not a subagent's or another kind of line. */
function isOwnUserFrame(frame: SeatFrame): boolean {
  return frame.type === "user" && isOwnFrame(frame);
}

function identityOf(frame: SeatFrame | undefined): string | undefined {
  const uuid = frame?.uuid;
  if (typeof uuid === "string" && uuid.length > 0) {
    return uuid;
  }
  return undefined;
}

/** The uuid of the seat's own top-level user frame (including `""`, matching admission), or none otherwise. */
function ownUserUuidOf(frame: SeatFrame): string | undefined {
  if (!isOwnUserFrame(frame)) {
    return undefined;
  }
  if (typeof frame.uuid === "string") {
    return frame.uuid;
  }
  return undefined;
}

/** The identity of an echo the program marked a replay; none when the frame is no such echo or names no identity. */
function replayedEchoOfFrame(frame: SeatFrame): string | undefined {
  if (frame.isReplay === true && isOwnUserFrame(frame)) {
    return identityOf(frame);
  }
  return undefined;
}

/** String-entry wrapper for policy tests that pass raw JSON lines. */
function replayedEchoOf(line: string): string | undefined {
  const frame = parsedSeatLine(line);
  if (frame === undefined) {
    return undefined;
  }
  return replayedEchoOfFrame(frame);
}

/**
 * The identity a decoded user frame is remembered by. A replayed echo is remembered by its own. A frame that paid for
 * the message Desktop named `paid` and carries no mark is that message's first echo only when the whole frame says so:
 * the seat's own user line, under that very non-empty name. Any other frame is remembered as nothing.
 */
function shownEchoOfFrame(frame: SeatFrame, paid: InputKey | undefined): string | undefined {
  const replayed = replayedEchoOfFrame(frame);
  if (replayed !== undefined || typeof paid !== "string" || paid.length === 0) {
    return replayed;
  }
  if (isOwnUserFrame(frame) && frame.isReplay === undefined && frame.uuid === paid) {
    return paid;
  }
  return undefined;
}

/** String-entry wrapper for tests calling `shownEchoOf` directly on a JSON line. */
function shownEchoOf(line: string, paid: InputKey | undefined): string | undefined {
  const frame = parsedSeatLine(line);
  if (frame === undefined) {
    return undefined;
  }
  return shownEchoOfFrame(frame, paid);
}

/** Prefer an exact message and origin. Only a streamed head with no visible UUID or full message needs FIFO. */
function matchingAnonymous(
  pending: ReadonlySet<InputKey>,
  signature: bigint | undefined,
): AnonymousInput | undefined {
  let partial: AnonymousInput | undefined;
  for (const key of pending) {
    if (typeof key === "object") {
      if (key.signature === signature) {
        return key;
      }
      if (key.signature === undefined) {
        partial ??= key;
      }
    }
  }
  return partial;
}

/**
 * The message sent without a uuid that a replayed echo pays for. An unfamiliar UUID can belong to a generated echo, a
 * tool result or a replay unrelated to this queue, so only the seat's own replayed user frame pays, by its message.
 */
function anonymousEchoOfFrame(frame: SeatFrame, pending: ReadonlySet<InputKey>): AnonymousInput | undefined {
  for (const key of pending) {
    if (typeof key === "object") {
      if (!(frame.isReplay === true && isOwnUserFrame(frame))) {
        return undefined;
      }
      return matchingAnonymous(pending, signatureOf(frame));
    }
  }
  return undefined;
}

export {
  anonymousEchoOfFrame,
  ownUserUuidOf,
  replayedEchoOf,
  replayedEchoOfFrame,
  shownEchoOf,
  shownEchoOfFrame,
};
