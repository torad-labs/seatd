import { controlError } from "../acp/acp-control-frames.policy.ts";
import { errorResultFrame } from "../acp/acp-frames.policy.ts";
import { notClearedFrame, typedClearOf } from "./pipe-clear.policy.ts";
import { seatLineOf, uuidOfUserLine } from "./pipe-open-turn.policy.ts";

/** Only for lines the launcher still owned, never for a request already delivered to the program. */
function unwrittenFrame(
  line: string,
  context: { readonly sessionId: string; readonly isTerminal: boolean; uuid(): string },
): string {
  const clear = typedClearOf(line);
  if (clear !== undefined) {
    return notClearedFrame(clear, {
      oldId: context.sessionId,
      uuid: context.uuid(),
      reason: "The conversation was not cleared: input closed before the new conversation could start.",
    });
  }
  const asked = seatLineOf(line);
  if (asked.kind === "request") {
    let reason = "Input closed before the model was changed.";
    if (context.isTerminal) {
      reason = "The session ended before the model was changed.";
    }
    return JSON.stringify(controlError(asked.requestId, reason));
  }
  const result = errorResultFrame(context, "This message was not sent to a program: input closed first.");
  return JSON.stringify({ ...result, ...Object.fromEntries([["user_message_uuid", uuidOfUserLine(line)]]) });
}

export { unwrittenFrame };
