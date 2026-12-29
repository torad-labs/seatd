import { errorResultFrame, type FrameContext } from "../acp/acp-frames.policy.ts";
import { recordField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation } from "../stream/operation.types.ts";

type Terminal = Extract<Observation, { kind: "terminal" }>;
function terminalFrame(context: FrameContext, event: Terminal): JsonRecord {
  if (event.status !== "success") {
    const error = errorResultFrame(context, `Native turn ${event.status}`, event.id);
    let reason: string | undefined;
    if (event.status === "interrupted") {
      reason = "cancelled";
    }
    return {
      ...error,
      ...wireObject([
        ["duration_ms", event.elapsedMs],
        ["stop_reason", reason],
      ]),
    };
  }
  const { result } = event;
  const duration = event.elapsedMs;
  return wireObject([
    ["type", "result"],
    ["subtype", "success"],
    ["is_error", false],
    ["result", result.response],
    ["user_message_uuid", event.id],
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
