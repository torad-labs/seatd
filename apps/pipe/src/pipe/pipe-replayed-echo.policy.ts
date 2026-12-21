import { type AnonymousInput, type InputKey, parsedSeatLine, signatureOf } from "./pipe-open-turn.policy.ts";

/*
 * What a user line a program writes is an echo of, read from the whole line. An echo is a message the program shows,
 * taken now or long ago. The turn watch remembers echoes for the launch (`pipe-open-turn-ledger.service.ts`), and one
 * it has seen before is history, so what is read here has to be exactly what a JSON reader takes the line to say. The
 * whole line is parsed: of a name written twice the last counts, and a name may be spelled with an escape. A line
 * that is not complete JSON, or is not the seat's own user line (a subagent's, or another type by the last `type` it
 * names), is an echo of nothing, so a line that only begins like an echo can never stand for one that comes later.
 */

/** The mark's name as it is usually written. */
const REPLAY_MARKER = '"isReplay"';
/** What a name spelled with an escape holds: the only other way a line can carry the mark. */
const ESCAPE_MARKER = "\\u";

type Frame = Readonly<Record<string, unknown>>;

/** Whether the decoded line is the seat's own top-level user line, and not a subagent's or another kind of line. */
function isOwnUserLine(frame: Frame): boolean {
  const parent = frame.parent_tool_use_id;
  return frame.type === "user" && frame.isSidechain !== true && (parent === undefined || parent === null);
}

/** The decoded line when it is the seat's own user line marked a replay. A line that cannot hold the mark is not read. */
function replayedFrameOf(line: string): Frame | undefined {
  if (!(line.includes(REPLAY_MARKER) || line.includes(ESCAPE_MARKER))) {
    return undefined;
  }
  const frame = parsedSeatLine(line);
  if (frame?.isReplay === true && isOwnUserLine(frame)) {
    return frame;
  }
  return undefined;
}

function identityOf(frame: Frame | undefined): string | undefined {
  const uuid = frame?.uuid;
  if (typeof uuid === "string" && uuid.length > 0) {
    return uuid;
  }
  return undefined;
}

/** The identity of an echo the program marked a replay; none when the line is no such echo or names no identity. */
function replayedEchoOf(line: string): string | undefined {
  return identityOf(replayedFrameOf(line));
}

/**
 * The identity a line of a turn is remembered by. A replayed echo is remembered by its own. A line that paid for the
 * message Desktop named `paid` and carries no mark is that message's first echo only when the whole line says so: the
 * seat's own user line, under that very name. Any other line is remembered as nothing, whatever it paid for.
 */
function shownEchoOf(line: string, paid: InputKey | undefined): string | undefined {
  const replayed = replayedEchoOf(line);
  if (replayed !== undefined || typeof paid !== "string") {
    return replayed;
  }
  const frame = parsedSeatLine(line);
  if (frame !== undefined && isOwnUserLine(frame) && frame.isReplay === undefined && frame.uuid === paid) {
    return paid;
  }
  return undefined;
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
 * tool result or a replay unrelated to this queue, so only the seat's own replayed user line pays, by its message.
 */
function anonymousEchoOf(line: string, pending: ReadonlySet<InputKey>): AnonymousInput | undefined {
  for (const key of pending) {
    if (typeof key === "object") {
      const frame = replayedFrameOf(line);
      if (frame === undefined) {
        return undefined;
      }
      return matchingAnonymous(pending, signatureOf(frame));
    }
  }
  return undefined;
}

export { anonymousEchoOf, replayedEchoOf, shownEchoOf };
