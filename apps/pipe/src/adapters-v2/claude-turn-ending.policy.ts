import type { CorePayloads, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isInterruptedResult } from "../acp/acp-stop-reason.policy.ts";

/* How a turn of Claude Code's stream ended, and what it came to. */

type Status = CorePayloads["turnEnded"]["status"];
type Ending = Pick<CorePayloads["turnEnded"], "status" | "reply" | "detail">;

const MAX_DETAIL = 2000;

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
  said: {
    readonly text: string;
    readonly partial: string;
    readonly isAmbiguous: boolean;
    readonly isMixed: boolean;
    readonly isRobbed: boolean;
  },
): Ending {
  let text = said.text + said.partial;
  let isUnsure = said.isAmbiguous || said.isMixed || (said.isRobbed && text.length === 0);
  if (typeof frame.result === "string" && frame.result.length > 0) {
    text = frame.result;
    isUnsure = said.isAmbiguous;
  }
  let status = statusOf(frame);
  if (status === "succeeded" && isUnsure) {
    status = "incomplete";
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
