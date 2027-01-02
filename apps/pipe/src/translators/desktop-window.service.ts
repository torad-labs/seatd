import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { userReplayFrame } from "../acp/acp-user-author.policy.ts";
import type { Observation, SurfaceAct } from "../stream/operation.types.ts";
import type { DesktopOutput } from "./desktop-projection.types.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

/*
 * What goes back into the person's input box. Desktop takes text for it only from a program its window is attached to,
 * and attaches its window to one that says it takes windows. Such a program may also draw parts of the window itself.
 * This one draws none of them, so Desktop draws each as it always does.
 */

const DRAWN_BY_DESKTOP =
  "AgentRow AskUserQuestion AssistantMessage CommandOutput InfoNotice Spinner ToolGroup ToolProgress ToolResult ToolUse TurnDuration UserMessage AbovePrompt BesidePrompt ContextMenu Pane Theme";

function surfaceAnswer(act: SurfaceAct): JsonRecord {
  switch (act) {
    case "attach":
      return { surfaces: ["desktop"], unhooked: DRAWN_BY_DESKTOP.split(" ") };
    case "render":
      return { hooked: false };
    case "panes":
      return { panes: [] };
    default:
      return {};
  }
}

function windows(
  projection: DesktopOutput,
  event: Extract<Observation, { kind: "surface" | "handedBack" | "draft" }>,
): void {
  const { id } = event;
  const { window, context } = projection;
  if (event.kind === "surface") {
    projection.send(controlOkFrame(id, surfaceAnswer(event.act)));
    return;
  }
  if (event.kind === "handedBack") {
    // The owner stopped and holds this message no more. Desktop counts a message as its own again when it is named
    // once as sent and then as cancelled. One that Desktop did not send is not shown as the person's.
    if (event.isForeign !== true) {
      const content = [{ type: "text", text: event.text ?? "" }];
      projection.write(
        userReplayFrame(context.sessionId, { message: { role: "user", content } }, { uuid: id }),
      );
    }
    projection.lifecycle(id, "cancelled");
    return;
  }
  if (window !== undefined) {
    projection.write(
      controlRequest(
        id,
        "ui_prompt_fill",
        wireObject([
          ["client_id", window],
          ["plugin", "seatd"],
          // Desktop adds it to what the person has typed with nothing between them, so the space comes with it.
          ["text", ` ${event.text}`],
          ["mode", "append"],
        ]),
      ),
    );
  }
}

export { windows };
