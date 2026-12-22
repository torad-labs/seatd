import type { CorePayloads, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isInterruptedResult } from "../acp/acp-stop-reason.policy.ts";

/* How a turn of Claude Code's stream ended, and what it came to. */

type Status = CorePayloads["turnEnded"]["status"];
type Ending = Pick<CorePayloads["turnEnded"], "status" | "reply" | "detail">;

const MAX_DETAIL = 2000;
/**
 * How `agy` says that it could not go on, as when its quota is spent: as text of the turn, which it then ends like
 * any other. No reply of a model begins with an empty line and this sign, and is that one line.
 */
const AGY_NOTICE = /^\n⚠ [^\n]+\n$/u;

function statusOf(frame: Fields): Status {
  if (frame.subtype === "interrupted" || frame.stop_reason === "interrupted" || isInterruptedResult(frame)) {
    return "interrupted";
  }
  if (frame.subtype !== "success" || frame.is_error === true) {
    return "failed";
  }
  return "succeeded";
}

function endingOf(
  frame: Fields,
  said: { readonly text: string; readonly partial: string; readonly isAmbiguous: boolean },
  adapter: string,
): Ending {
  let text = said.text + said.partial;
  if (typeof frame.result === "string" && frame.result.length > 0) {
    text = frame.result;
  }
  let status = statusOf(frame);
  if (status === "succeeded" && said.isAmbiguous) {
    status = "incomplete";
  } else if (status === "succeeded" && adapter === "agy" && AGY_NOTICE.test(text)) {
    status = "failed";
  }
  if (status === "succeeded") {
    return { status, reply: text };
  }
  const detail = text.trim().slice(0, MAX_DETAIL);
  if (detail.length === 0) {
    return { status, reply: null };
  }
  return { status, reply: null, detail };
}

export type { Ending };
export { endingOf };
