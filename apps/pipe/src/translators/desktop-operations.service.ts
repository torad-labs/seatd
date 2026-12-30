import {
  assistantFrame,
  errorResultFrame,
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
import { failureMessage } from "../stream/operation-failure.policy.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { combineLookup } from "./desktop-lookup.policy.ts";
import { notices } from "./desktop-notices.service.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";
/** Only the framing of one unfinished streaming message. The final body comes from the owner's result. */
import type { DesktopContext } from "./desktop-projection.types.ts";
import { ready, version, withdrawal } from "./desktop-ready.service.ts";
import { childFrame, taskFrame } from "./desktop-review.policy.ts";
import { type Terminal, terminalFrame } from "./desktop-terminal.policy.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

class DesktopProjection implements OperationTranslator {
  stream: string | undefined;
  readonly context: DesktopContext;
  readonly send: (line: string) => void;
  read(line: string): ReturnType<typeof desktopCommand> {
    const command = desktopCommand(line, this.context.sessionId);
    if (command.kind !== "open" || !this.context.lookup) {
      return command;
    }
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
  text(delta: string, model = ""): void {
    const { context } = this;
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
    const model = stringField(event.result, "model") ?? "";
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
    if (event.isIdle === true) {
      this.write(sessionStateChangedFrame(context, "idle"));
    }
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
    const { id, kind } = event;
    switch (kind) {
      case "terminationSent":
        // Hook answer alone is not a queue acceptance or a started command.
        return;
      case "transport":
        return;
      case "inputReceipt":
      case "terminalGesture":
      case "pendingRows":
      case "nativePromotion":
        return;

      case "childMessage":
        this.write(childFrame(this.context, event));
        return;
      case "taskStarted":
      case "taskEnded":
        this.write(taskFrame(this.context, event));
        return;
      case "callbackIssue":
        // This is a scoped diagnostic, never another response to a response.
        this.system("notification", {
          [wireNames.requestId]: id,
          message: failureMessage(event.reason),
          [wireNames.seatdReason]: event.reason,
        });
        return;
      case "unresolvedInput": {
        let message = "seatd could not confirm pickup of an outstanding input. Delivery remains uncertain.";
        if (event.stage === "reply") {
          message = "AGY read these inputs together. No single Desktop input identifies the reply.";
        }
        this.system("notification", { message, [wireNames.commandUuid]: id });
        return;
      }
      case "pendingInput":
        this.lifecycle(id, "queued");
        return;
      case "nativeIdentity":
        this.system("notification", wireObject([[wireNames.nativeConversationId, event.conversation]]));
        return;
      case "ownerRead":
        this.write(sessionStateChangedFrame(this.context, "running"));
        this.lifecycle(id, "started");
        return;
      case "pickup":
        this.lifecycle(id, "started");
        return;
      default:
        this.status(event);
    }
  }
  private status(
    event: Exclude<
      Observation,
      {
        kind:
          | "terminationSent"
          | "transport"
          | "inputReceipt"
          | "terminalGesture"
          | "pendingRows"
          | "nativePromotion"
          | "childMessage"
          | "taskStarted"
          | "taskEnded"
          | "callbackIssue"
          | "unresolvedInput"
          | "pendingInput"
          | "nativeIdentity"
          | "ownerRead"
          | "pickup";
      }
    >,
  ): void {
    const { id } = event;
    switch (event.kind) {
      case "withdrawal":
        withdrawal(this, event);
        return;
      case "version":
        version(this, event);
        return;
      case "ready":
        ready(this, event);
        return;
      case "settings":
      case "usage":
      case "context":
      case "status":
      case "taskOutput":
      case "hooks":
      case "ack":
        this.send(controlOkFrame(id, event.facts));
        return;
      case "progress":
        this.text(event.text, stringField(event.detail, "model") ?? "");
        return;
      case "terminal":
        this.finish(event);
        return;
      default:
        notices(this, event);
    }
  }

  private lifecycle(id: string, state: "queued" | "started"): void {
    this.write(
      wireObject([
        ["type", "command_lifecycle"],
        ["command_uuid", id],
        ["state", state],
        ["session_id", this.context.sessionId],
      ]),
    );
  }

  disconnect(id: string): void {
    const { context } = this;
    if (this.stream !== undefined) {
      this.part(blockStopEvent(0));
      for (const end of messageEndEvents("stop_sequence")) {
        this.part(end);
      }
      this.stream = undefined;
    }
    this.write(
      errorResultFrame(
        context,
        "seatd [unknown_outcome] Native connection lost. Delivery is uncertain. Do not replay.",
        id,
      ),
    );
  }
}

function desktopOperations(context: DesktopContext, send: (line: string) => void): OperationTranslator {
  return new DesktopProjection(context, send);
}

export { desktopOperations };
