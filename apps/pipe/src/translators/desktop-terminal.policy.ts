import { errorResultFrame, type FrameContext } from "../acp/acp-frames.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { stoppedResultFieldsOf } from "../acp/acp-stop-reason.policy.ts";
import type { Observation } from "../stream/operation.types.ts";

type Terminal = Extract<Observation, { kind: "terminal" }>;
/** The message a turn answers. One the program began by itself answers none. */
function messageOf({ id }: Terminal): string | undefined {
  if (id === "") {
    return undefined;
  }
  return id;
}
function terminalFrame(context: FrameContext, event: Terminal): JsonRecord {
  if (event.status === "interrupted") {
    // A turn the person stopped is no failure. Desktop tells the two apart by these fields alone.
    const { errors, terminalReason, stopReason } = stoppedResultFieldsOf({
      error: undefined,
      isToolCut: false,
    });
    return {
      ...errorResultFrame(context, "", messageOf(event)),
      ...wireObject([
        ["duration_ms", event.elapsedMs],
        ["errors", errors],
        ["terminal_reason", terminalReason],
        ["stop_reason", stopReason],
      ]),
    };
  }
  if (event.status !== "success") {
    const said = stringField(event.result, "error") ?? `Native turn ${event.status}`;
    return {
      ...errorResultFrame(context, said, messageOf(event)),
      ...wireObject([["duration_ms", event.elapsedMs]]),
    };
  }
  const { result } = event;
  const duration = event.elapsedMs;
  return wireObject([
    ["type", "result"],
    ["subtype", "success"],
    ["is_error", false],
    ["result", result.response],
    ["user_message_uuid", messageOf(event)],
    ["uuid", context.uuid()],
    ["session_id", context.sessionId],
    ["duration_ms", duration],
    ["num_turns", result.num_turns],
    ["usage", recordField(result, "usage")],
    ["stop_reason", result.finished_reason],
  ]);
}

export type { Terminal };
export { terminalFrame };
