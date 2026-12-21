import { parsedSeatLine } from "./pipe-open-turn.policy.ts";

/*
 * The identity of an echo the program marked a replay: a message it shows, taken now or long ago. The turn watch
 * remembers these identities for the launch (`pipe-open-turn-ledger.service.ts`), and an echo it has seen before is
 * history, so what is remembered has to be exactly what a JSON reader takes the line to say. The whole line is
 * parsed: of a name written twice the last counts, and a name may be spelled with an escape. A line that is not
 * complete JSON, that is no such echo, that is not the seat's own user line (a subagent's, or another type by the
 * last `type` it names), or that names no identity is remembered as nothing, so a line that only begins like an echo
 * can never stand for one that comes later.
 */

/** The mark's name as it is usually written. */
const REPLAY_MARKER = '"isReplay"';
/** What a name spelled with an escape holds: the only other way a line can carry the mark. */
const ESCAPE_MARKER = "\\u";

/** Whether the decoded line is the seat's own top-level user line, and not a subagent's or another kind of line. */
function isOwnUserLine(frame: Readonly<Record<string, unknown>>): boolean {
  const parent = frame.parent_tool_use_id;
  return frame.type === "user" && frame.isSidechain !== true && (parent === undefined || parent === null);
}

function replayedEchoOf(line: string): string | undefined {
  if (!(line.includes(REPLAY_MARKER) || line.includes(ESCAPE_MARKER))) {
    return undefined;
  }
  const frame = parsedSeatLine(line);
  if (frame?.isReplay !== true || !isOwnUserLine(frame)) {
    return undefined;
  }
  const { uuid } = frame;
  if (typeof uuid === "string" && uuid.length > 0) {
    return uuid;
  }
  return undefined;
}

export { replayedEchoOf };
