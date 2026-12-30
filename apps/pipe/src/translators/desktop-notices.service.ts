import { errorResultFrame } from "../acp/acp-frames.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { Observation } from "../stream/operation.types.ts";
import { failureMessage } from "../stream/operation-failure.policy.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import type { DesktopOutput } from "./desktop-projection.types.ts";
import { reviewFrame } from "./desktop-review.policy.ts";
import { controlErrorFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

type Notification = Extract<
  Observation,
  {
    kind:
      | "review"
      | "promptReview"
      | "toolProgress"
      | "toolRegistration"
      | "toolsListed"
      | "toolRpc"
      | "childProgress"
      | "hostRequest"
      | "ask"
      | "withdrawn"
      | "opportunity"
      | "stopHook"
      | "unavailable"
      | "lost";
  }
>;
function notices(projection: DesktopOutput, event: Notification): void {
  const { context } = projection;
  const { id } = event;

  switch (event.kind) {
    case "promptReview":
      projection.write(
        controlRequest(id, "hook_callback", {
          [wireNames.callbackId]: event.callback,
          input: {
            [wireNames.sessionId]: context.sessionId,
            cwd: event.cwd,
            [wireNames.hookEventName]: "UserPromptSubmit",
            prompt: event.prompt,
          },
        }),
      );
      return;
    case "review": {
      projection.write(reviewFrame(context, event));
      return;
    }
    case "toolProgress":
      projection.write(
        wireObject([
          ["type", "tool_progress"],
          ["session_id", context.sessionId],
          ["uuid", context.uuid()],
          ["tool_name", event.name],
          ["tool_use_id", `${id}/step-${event.step}`],
          ["elapsed_time_seconds", event.elapsed],
        ]),
      );
      return;
    case "childProgress":
      projection.system(
        "task_progress",
        wireObject([
          ["task_id", event.child],
          ["description", event.description],
          ["summary", event.state],
          ["task_type", "local_agent"],
        ]),
      );
      return;

    default:
      remaining(projection, event);
  }
}
function remaining(projection: DesktopOutput, event: Notification): void {
  const { id } = event;
  const { context, send } = projection;
  switch (event.kind) {
    case "toolRegistration":
    case "toolsListed":
      return;
    case "toolRpc":
      projection.write(
        controlRequest(id, "mcp_message", {
          [wireNames.nativeServerName]: event.server,
          message: event.message,
        }),
      );
      return;
    case "hostRequest":
      projection.write(controlRequest(id, event.name, event.fields));
      return;
    case "ask":
      projection.ask(event);
      return;
    case "withdrawn":
    case "opportunity":
    case "stopHook":
      projection.hook(event);
      return;
    case "unavailable":
      if (event.isInput === true) {
        // A translation or transport error is not a command refusal by the owner.
        projection.write(errorResultFrame(context, failureMessage(event.reason), id));
      } else {
        send(controlErrorFrame(id, failureMessage(event.reason)));
      }
      return;
    case "lost":
      projection.disconnect(id);
      return;
    default:
      throw new Error("Unknown Desktop observation");
  }
}

export { notices };
