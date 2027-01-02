import { errorResultFrame, sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Observation, OperationTranslator } from "../stream/operation.types.ts";
import { failureMessage } from "../stream/operation-failure.policy.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { combineLookup } from "./desktop-lookup.policy.ts";
import { notices } from "./desktop-notices.service.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";
import type { DesktopContext } from "./desktop-projection.types.ts";
import { announce, ready, version, withdrawal } from "./desktop-ready.service.ts";
import { childFrame, messageFrame, partialFrames, taskFrame } from "./desktop-review.policy.ts";
import { type Terminal, terminalFrame } from "./desktop-terminal.policy.ts";
import { controlOkFrame } from "./desktop-translator-replies.policy.ts";
import { windows } from "./desktop-window.service.ts";
import { controlRequest } from "./desktop-wire.policy.ts";

/**
 * Each line in becomes one command, each observation out becomes its frames. Two addresses are kept between them: the
 * chat's name, which is AGY's own once AGY gives it, and the window attached to the chat, until it is detached.
 */
class DesktopProjection implements OperationTranslator {
  context: DesktopContext;
  window: string | undefined;
  readonly send: (line: string) => void;
  read(line: string): ReturnType<typeof desktopCommand> {
    const command = desktopCommand(line);
    if (command.kind === "surface" && command.act === "attach") {
      this.window = command.window;
    }
    if (command.kind === "surface" && command.act === "detach" && command.window === this.window) {
      this.window = undefined;
    }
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
    this.write(terminalFrame(context, event));
    if (event.id !== "") {
      this.lifecycle(event.id, "completed");
    }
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
  hook(event: Extract<Observation, { kind: "withdrawn" | "stopHook" }>): void {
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
      case "inputReceipt":
        // Hook answer alone is not a queue acceptance or a started command.
        return;
      case "childMessage":
      case "message":
      case "partial":
      case "partialEnd":
        this.words(event);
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
      case "nativeIdentity":
        // From here on the chat goes by AGY's own name for it, which is what Desktop opens it by again.
        this.context = { ...this.context, sessionId: event.conversation };
        announce(this, event);
        return;
      case "ownerRead":
      case "pickup":
        // A message that waited, or came from another program, begins a turn as well as any.
        this.write(sessionStateChangedFrame(this.context, "running"));
        if (id !== "") {
          this.started(id);
        }
        return;
      case "joined":
        this.lifecycle(id, "completed");
        return;
      case "mode":
        this.system("status", { status: null, permissionMode: event.mode });
        return;
      case "handedBack":
      case "draft":
      case "surface":
        windows(this, event);
        return;
      default:
        this.status(event);
    }
  }
  /** What was said and done in the chat, by AGY or by one it started. */
  private words(
    event: Extract<Observation, { kind: "childMessage" | "message" | "partial" | "partialEnd" }>,
  ): void {
    switch (event.kind) {
      case "childMessage":
        this.write(childFrame(this.context, event));
        return;
      case "message":
        this.write(messageFrame(this.context, event));
        return;
      default:
        for (const frame of partialFrames(this.context, event)) {
          this.write(frame);
        }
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
          | "message"
          | "partial"
          | "partialEnd"
          | "draft"
          | "surface"
          | "taskStarted"
          | "taskEnded"
          | "callbackIssue"
          | "mode"
          | "nativeIdentity"
          | "ownerRead"
          | "pickup"
          | "joined"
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
  /** Desktop keeps a message as one it may have to send again until it hears that the turn that read it is over. */
  lifecycle(id: string, state: "started" | "completed" | "cancelled"): void {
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
