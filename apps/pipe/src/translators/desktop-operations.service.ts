import { assistantFrame, errorResultFrame, sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import { stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { assistantMessageOf } from "../acp/acp-message-events.policy.ts";
import type { Observation, OperationTranslator } from "../stream/operation.types.ts";
import { failureMessage } from "../stream/operation-failure.policy.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { combineLookup } from "./desktop-lookup.policy.ts";
import { notices } from "./desktop-notices.service.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";
import type { DesktopContext } from "./desktop-projection.types.ts";
import { ready, version, withdrawal } from "./desktop-ready.service.ts";
import { childFrame, taskFrame } from "./desktop-review.policy.ts";
import { type Terminal, terminalFrame } from "./desktop-terminal.policy.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

/** Each line in becomes one command, each observation out becomes its frames. Nothing is kept between them. */
class DesktopProjection implements OperationTranslator {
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
  finish(event: Terminal): void {
    const { context } = this;
    const model = stringField(event.result, "model") ?? "";
    const reply = stringField(event.result, "response");
    if (reply !== undefined && reply.length > 0 && event.status === "success") {
      const message = assistantMessageOf({
        id: context.uuid(),
        model,
        content: [{ type: "text", text: reply }],
        stopReason: "end_turn",
      });
      this.write(assistantFrame(context.sessionId, message, { uuid: context.uuid() }));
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
      case "inputReceipt":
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
      case "unresolvedInput":
        this.system("notification", {
          message: "seatd could not confirm pickup of an outstanding input. Delivery remains uncertain.",
          [wireNames.commandUuid]: id,
        });
        return;
      case "nativeIdentity":
        this.system("notification", wireObject([[wireNames.nativeConversationId, event.conversation]]));
        return;
      case "ownerRead":
        this.write(sessionStateChangedFrame(this.context, "running"));
        this.started(id);
        return;
      case "pickup":
        this.started(id);
        return;
      case "handedBack":
        // The owner stopped and holds this message no more. Desktop's word for that is a cancelled command.
        this.lifecycle(id, "cancelled");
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
          | "inputReceipt"
          | "childMessage"
          | "taskStarted"
          | "taskEnded"
          | "callbackIssue"
          | "unresolvedInput"
          | "nativeIdentity"
          | "ownerRead"
          | "pickup"
          | "handedBack";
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
      case "terminal":
        this.finish(event);
        return;
      default:
        notices(this, event);
    }
  }

  /** The owner read this message. Until then Desktop hears nothing of it: what waits in AGY is AGY's to say. */
  private started(id: string): void {
    this.lifecycle(id, "started");
  }
  private lifecycle(id: string, state: "started" | "cancelled"): void {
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
