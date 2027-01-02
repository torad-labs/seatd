import { parseJsonRecordLine, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";

const OPENING = "initialize";
/** Names the opening nobody asked for, in its own answer. */
const UNASKED_OPENING = "seatd-opening";

function isOpening(line: string): boolean {
  const frame = parseJsonRecordLine(line);
  return (
    frame?.type === "control_request" && stringField(recordField(frame, "request"), "subtype") === OPENING
  );
}

/**
 * The caller's lines. Claude Code takes a message from a caller that never opened it, so one whose first line is
 * anything else has the program opened for it, as its launch asks. Its own line comes right after, untouched.
 */
async function* openedLines(lines: AsyncIterable<string>): AsyncGenerator<string> {
  let isFirst = true;
  for await (const line of lines) {
    if (isFirst && !isOpening(line)) {
      yield JSON.stringify(
        wireObject([
          ["type", "control_request"],
          ["request_id", UNASKED_OPENING],
          ["request", { subtype: OPENING }],
        ]),
      );
    }
    isFirst = false;
    yield line;
  }
}

export { openedLines };
