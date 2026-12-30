import { combineLookup } from "./desktop-lookup.policy.ts";
import type { ToolLookup } from "../stream/operation.types.ts";
import {failureMessage} from "../stream/operation-failure.policy.ts";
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
import {childFrame, reviewFrame, taskFrame } from "./desktop-review.policy.ts";
import { type Terminal, terminalFrame } from "./desktop-terminal.policy.ts";
import { controlErrorFrame, controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

type Notification = Extract<
  Observation,
  {
    kind:
      | "review"
      | "promptReview"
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
type DesktopContext=FrameContext & {readonly contractVersion?:string;readonly lookup?: ToolLookup};
class DesktopProjection implements OperationTranslator {
  stream: string | undefined;
  model = "";
  readonly context: DesktopContext;
  readonly send: (line: string) => void;
  read(line: string): ReturnType<typeof desktopCommand> {
    const command = desktopCommand(line, this.context.sessionId);
    if (command.kind !== "open" || !this.context.lookup) return command;
    return { ...command, lookup: combineLookup(this.context.lookup, command.lookup) };
  }
  constructor(context: DesktopContext, send: (line: string) => void) {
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
  text(delta: string): void {
    const { context, model } = this;
    if (!delta) {
      return;
    }
    if (this.stream === undefined) {
      this.stream = context.uuid();
      this.part(messageStartEvent(this.stream, model));
      this.part(blockStartEvent(0, { type: "text", text: "" }));
    }
    this.part(blockDeltaEvent(0, "text", delta));
  }
  finish(event: Terminal): void {
    const { context, stream } = this;
    const model = stringField(event.result, "model") || this.model;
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
        ["tools", event.tools ?? []],
        // Desktop reads these lists before the SDK publishes server status.
        ["mcp_servers",event.servers??[]],
        ["slash_commands", []],
        ["plugins", []],
        ["cwd", event.cwd],
        ["native_permission_mode", event.permission],
        ["capabilities", event.queuePromotion ? ["update_queued_message_v1"] : []],
        ["native_conversation_id", event.conversation],
        ["claude_code_version",this.context.contractVersion],
        ["provider_bridge",this.context.contractVersion && "seatd"],
      ]),
    );
    this.send(
      controlOkFrame(
        id,
        wireObject([
          ["session_state", "idle"],
          ["seatd_unavailable",event.omitted],
          ["claude_code_version",this.context.contractVersion],
          ["provider_bridge",this.context.contractVersion && "seatd"],
          ["commands",[]],
          ["agents",[]],
          ["models",event.models?[...event.models]:[]],
          ["pending_permission_requests",[]],
          ["pending_user_dialog_requests",[]],
          ["pending_elicitation_requests",[]],
          ["capabilities", event.queuePromotion ? ["update_queued_message_v1"] : []],
          ["current_permission_mode", event.permission??"default"],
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
        // Hook answer alone is not a queue acceptance or a started command.
        return;
      case "childMessage":
        this.write(childFrame(context,event));return;
      case "taskStarted":
      case "taskEnded":
        this.write(taskFrame(context, event));
        return;
      case "transport":
        return;
      case "withdrawal": {
        // The SDK branches on response.cancelled and will re-key and resend
        // on true. Require a provably unsent transfer or witnessed owner recall and draft removal.
        const cancelled = event.disposition === "before_dispatch" || event.disposition === "native_recalled";
        send(controlOkFrame(id, {
          cancelled,
          seatd_source: event.disposition === "native_recalled" ? "native_terminal" : "seatd",
          seatd_reason: event.disposition,
          ...(!cancelled && { seatd_unavailable: ["cancel_async_message"] }),
        }));
        return;
      }
      case "callbackIssue":
        // This is a scoped diagnostic, never another response to a response.
        this.system("notification",{request_id:id,message:failureMessage(event.reason),seatd_reason:event.reason});
        return;
      case "unresolvedInput":
        this.system("notification",{message:"seatd could not confirm pickup of an outstanding input. Delivery remains uncertain.",command_uuid:id});
        return;
      case "inputReceipt":
      case "terminalGesture":
      case "pendingRows":
      case "nativePromotion":
        return;
      case "pendingInput":
        this.write(wireObject([["type","command_lifecycle"],["command_uuid",id],["state","queued"],["session_id",context.sessionId]]));
        return;
      case "ownerRead":
        this.write(sessionStateChangedFrame(context,"running"));
        this.write(wireObject([["type","command_lifecycle"],["command_uuid",id],["state","started"],["session_id",context.sessionId]]));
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
      case "version": {
        // As in the Codex stand-in, Desktop asks about its launcher contract.
        // Retain both version domains. A standalone caller asks about the native binary.
        const contract = this.context.contractVersion;
        send(controlOkFrame(id, contract ? {
          version: contract, provider_bridge: "seatd", native_version: event.facts.version,
        } : event.facts));
        return;
      }
      case "settings":
      case "usage":
      case "context":
      case "status":
      case "taskOutput":
      case "hooks":
      case "ack":
        send(controlOkFrame(id, event.facts));
        return;
      case "progress":
        this.text(event.text);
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
    this.write(errorResultFrame(context, "seatd [unknown_outcome] Native connection lost. Delivery is uncertain. Do not replay.", id));
  }
  private notify(event: Notification): void {
    const { id } = event;
    const { context, send } = this;
    switch (event.kind) {
      case "promptReview":
        this.write(controlRequest(id,"hook_callback",{callback_id:event.callback,input:{session_id:context.sessionId,cwd:event.cwd,hook_event_name:"UserPromptSubmit",prompt:event.prompt}}));
        return;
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
      case "toolRegistration":
      case "toolsListed":
        return;
      case "toolRpc":
        this.write(controlRequest(id,"mcp_message",{server_name:event.server,message:event.message}));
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
          // A translation or transport error is not a command refusal by the owner.
          this.write(errorResultFrame(context, failureMessage(event.reason), id));
        } else {
          send(controlErrorFrame(id, failureMessage(event.reason)));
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

function desktopOperations(context: DesktopContext, send: (line: string) => void): OperationTranslator {
  return new DesktopProjection(context, send);
}

export { desktopOperations };
