import {
  assistantFrame,
  errorResultFrame,
  type FrameContext,
  sessionStateChangedFrame,
  streamEventFrame,
} from "../acp/acp-frames.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  assistantMessageOf,
  blockDeltaEvent,
  blockStartEvent,
  blockStopEvent,
  messageEndEvents,
  messageStartEvent,
} from "../acp/acp-message-events.policy.ts";
import type { Observation, OperationTranslator } from "../stream/operation.types.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";
import { reviewFrame, taskFrame } from "./desktop-review.policy.ts";
import { type Terminal, terminalFrame } from "./desktop-terminal.policy.ts";
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

type Notification = Extract<
  Observation,
  {
    kind:
      | "review"
      | "toolProgress"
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
/** Only the framing of one unfinished streaming message. The final body comes from the owner's result. */
class DesktopProjection implements OperationTranslator {
  stream: string | undefined;
  model = "";
  readonly context: FrameContext;
  readonly send: (line: string) => void;
  read(line: string): ReturnType<typeof desktopCommand> {
    return desktopCommand(line, this.context.sessionId);
  }
  constructor(context: FrameContext, send: (line: string) => void) {
    this.context = context;
    this.send = send;
  }
  write(frame: JsonRecord): void {
    this.send(`${JSON.stringify(frame)}\n`);
  }
  part(event: JsonRecord): void {
    this.write(streamEventFrame(this.context, event));
  }
  system(subtype: string, details: JsonRecord): void {
    const { context } = this;
    this.write({
      ...wireObject([["session_id", context.sessionId]]),
      type: "system",
      subtype,
      uuid: context.uuid(),
      ...details,
    });
  }
  text(id: string, delta: string): void {
    const { context, model } = this;
    if (!delta) {
      return;
    }
    if (this.stream === undefined) {
      this.stream = context.uuid();
      this.write(sessionStateChangedFrame(context, "running"));
      this.write(
        wireObject([
          ["type", "command_lifecycle"],
          ["command_uuid", id],
          ["state", "started"],
          ["session_id", context.sessionId],
        ]),
      );
      this.part(messageStartEvent(this.stream, model));
      this.part(blockStartEvent(0, { type: "text", text: "" }));
    }
    this.part(blockDeltaEvent(0, "text", delta));
  }
  finish(event: Terminal): void {
    const { context, model, stream } = this;
    const reply = stringField(event.result, "response");
    if (reply !== undefined && reply.length > 0 && event.status === "success") {
      const message = assistantMessageOf({
        id: stream ?? context.uuid(),
        model,
        content: [{ type: "text", text: reply }],
        stopReason: "end_turn",
      });
      this.write(assistantFrame(context.sessionId, message, { uuid: context.uuid() }));
    }
    if (stream !== undefined) {
      this.part(blockStopEvent(0));
      let reason = "end_turn";
      if (event.status !== "success") {
        reason = "stop_sequence";
      }
      for (const end of messageEndEvents(reason)) {
        this.part(end);
      }
      this.stream = undefined;
    }
    this.write(terminalFrame(context, event));
    this.write(sessionStateChangedFrame(context, "idle"));
  }
  ready(event: Extract<Observation, { kind: "ready" }>): void {
    const { id } = event;
    this.model = event.model ?? "";
    this.system(
      "init",
      wireObject([
        ["model", event.model],
        ["tools", event.tools],
        ["cwd", event.cwd],
        ["native_permission_mode", event.permission],
        ["capabilities", []],
        ["native_conversation_id", event.conversation],
      ]),
    );
    this.send(
      controlOkFrame(
        id,
        wireObject([
          ["session_state", "idle"],
          ["capabilities", []],
          ["current_permission_mode", "default"],
        ]),
      ),
    );
  }
  ask(event: Extract<Observation, { kind: "ask" }>): void {
    const { id } = event;
    this.write(
      controlRequest(
        id,
        "can_use_tool",
        wireObject([
          ["tool_name", event.name],
          ["tool_use_id", event.call],
          ["input", event.input],
          ["agent_id", event.child],
        ]),
      ),
    );
  }
  hook(event: Extract<Observation, { kind: "withdrawn" | "opportunity" | "stopHook" }>): void {
    const { id } = event;
    if (event.kind === "withdrawn") {
      this.write(
        wireObject([
          ["type", "control_cancel_request"],
          ["request_id", id],
        ]),
      );
      return;
    }

    this.system(
      "hook_started",
      wireObject([
        ["hook_id", id],
        ["hook_event", event.scope],
        ["hook_name", event.scope],
      ]),
    );
  }
  tell(event: Observation): void {
    const { id } = event;
    const { send, context } = this;
    switch (event.kind) {
      case "terminationSent":
      case "transferred":
        // Hook answer alone is not a queue acceptance or a started command.
        return;
      case "taskStarted":
      case "taskEnded":
        this.write(taskFrame(context, event));
        return;
      case "pickup":
        this.write(
          wireObject([
            ["type", "command_lifecycle"],
            ["command_uuid", id],
            ["state", "started"],
            ["session_id", context.sessionId],
          ]),
        );
        return;
      case "ready":
        this.ready(event);
        return;
      case "settings":
      case "usage":
      case "context":
      case "status":
      case "version":
      case "taskOutput":
      case "hooks":
      case "ack":
        send(controlOkFrame(id, event.facts));
        return;
      case "progress":
        this.text(id, event.text);
        return;
      case "terminal":
        this.finish(event);
        return;
      default:
        this.notify(event);
    }
  }
  private disconnect(id: string): void {
    const { context } = this;
    if (this.stream !== undefined) {
      this.part(blockStopEvent(0));
      for (const end of messageEndEvents("stop_sequence")) {
        this.part(end);
      }
      this.stream = undefined;
    }
    this.write(errorResultFrame(context, "Native process disconnected. Delivery is uncertain.", id));
  }
  private notify(event: Notification): void {
    const { id } = event;
    const { context, send } = this;
    switch (event.kind) {
      case "review": {
        this.write(reviewFrame(context, event));
        return;
      }
      case "toolProgress":
        this.write(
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
        this.system(
          "task_progress",
          wireObject([
            ["task_id", event.child],
            ["description", event.description],
            ["summary", event.state],
            ["task_type", "local_agent"],
          ]),
        );
        return;
      case "hostRequest":
        this.write(controlRequest(id, event.name, event.fields));
        return;
      case "ask":
        this.ask(event);
        return;
      case "withdrawn":
      case "opportunity":
      case "stopHook":
        this.hook(event);
        return;
      case "unavailable":
        if (event.isInput === true) {
          this.write(errorResultFrame(context, event.reason, id));
        } else {
          send(controlErrorFrame(id, event.reason));
        }
        return;
      case "lost":
        this.disconnect(id);
        return;
      default:
        throw new Error("Unknown Desktop observation");
    }
  }
}

function desktopOperations(context: FrameContext, send: (line: string) => void): OperationTranslator {
  return new DesktopProjection(context, send);
}

export { desktopOperations };
