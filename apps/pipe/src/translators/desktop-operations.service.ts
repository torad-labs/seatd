import {
  assistantFrame,
  errorResultFrame,
  type FrameContext,
  sessionStateChangedFrame,
  streamEventFrame,
} from "../acp/acp-frames.policy.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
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
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

type Terminal = Extract<Observation, { kind: "terminal" }>;
function terminalFrame(context: FrameContext, event: Terminal): JsonRecord {
  if (event.status !== "success") {
    const error = errorResultFrame(context, `Native turn ${event.status}`, event.id);
    return {
      ...error,
      ...wireObject([
        ["duration_ms", event.elapsedMs],
        ["stop_reason", event.status === "interrupted" ? "cancelled" : undefined],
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
      case "review": {
        const input = wireObject([
          ["session_id", context.sessionId],
          ["cwd", event.cwd],
          ["hook_event_name", "PreToolUse"],
          ["tool_name", event.name],
          ["tool_input", event.input],
          ["tool_use_id", event.call],
          ["agent_id", event.child],
        ]);
        this.write(
          controlRequest(
            id,
            "hook_callback",
            wireObject([
              ["callback_id", event.callback],
              ["input", input],
              ["tool_use_id", event.call],
            ]),
          ),
        );
        return;
      }
      case "toolProgress":
        this.write(
          wireObject([
            ["type", "tool_progress"],
            ["session_id", context.sessionId],
            ["uuid", context.uuid()],
            ["tool_name", event.name],
            ["tool_use_id", id + "/step-" + event.step],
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
      default:
        if (this.stream !== undefined) {
          this.part(blockStopEvent(0));
          for (const end of messageEndEvents("stop_sequence")) this.part(end);
          this.stream = undefined;
        }
        this.write(errorResultFrame(context, "Native process disconnected. Delivery is uncertain.", id));
        return;
    }
  }
}

function desktopOperations(context: FrameContext, send: (line: string) => void): OperationTranslator {
  return new DesktopProjection(context, send);
}

export { desktopOperations };
