import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type {
  PipeAnswerPermissionCommand,
  PipeControlCommand,
  PipeControlOutcome,
} from "@seatd/protocol/pipe-control-wire";
import type { ActionDriver } from "../actions/action-server.port.ts";
import type { CurrentEntity } from "../actions/pipe-capability.policy.ts";

/*
 * A control command of the daemon's as the action the ledger keeps, and an `answer_prompt` action from the socket as
 * the command that answers it. Both name a request to use a tool as its prompt's card does: `native` is the
 * program's request, `call` the tool call it is for and `callFingerprint` that call's fingerprint.
 */

type ControlAction = Pick<PipeAction, "kind" | "class" | "payload" | "targetEntity">;
type DriverOutcome = Awaited<ReturnType<ActionDriver["actuate"]>>;

function permissionFields(command: PipeAnswerPermissionCommand): ControlAction {
  const { requestId, toolUseId, fingerprint, decision, message } = command;
  return {
    kind: "answer_prompt",
    class: "control",
    targetEntity: { kind: "prompt", id: requestId },
    payload: {
      native: requestId,
      call: toolUseId,
      callFingerprint: fingerprint,
      decision,
      ...(message !== undefined && { message }),
    },
  };
}

function controlFields(command: PipeControlCommand): ControlAction {
  if (command.kind === "answerPermission") {
    return permissionFields(command);
  }
  if (command.kind === "answerQuestion") {
    return {
      kind: "answer_question",
      class: "control",
      targetEntity: { kind: "prompt", id: command.toolUseId ?? command.id },
      payload: JSON.parse(JSON.stringify(command)),
    };
  }
  if (command.kind === "stopTask") {
    return { kind: "stop_task", class: "control", payload: { ...command } };
  }
  if (command.kind === "pipeSetModel" || command.kind === "desktopSetModel") {
    return { kind: "set_model", class: "ordinary", payload: { ...command, value: command.model } };
  }
  return { kind: "set_effort", class: "ordinary", payload: { ...command, value: command.effort } };
}

/**
 * The prompt a daemon's answer stands for while the ledger admits it. Whether the program still asks it is decided
 * by whoever follows the seat's prompts, at the moment the answer would be written.
 */
function promptOf(command: PipeControlCommand): CurrentEntity | undefined {
  if (command.kind === "answerQuestion") {
    return { kind: "prompt", id: command.toolUseId ?? command.id, state: "open", promptType: "question" };
  }
  if (command.kind === "answerPermission") {
    const { requestId: id, fingerprint: callFingerprint } = command;
    return { kind: "prompt", id, state: "open", promptType: "permission", callFingerprint };
  }
  return undefined;
}

/** The command an `answer_prompt` action is, or none when it leaves out any of what it must name. */
function permissionCommandOf({
  id,
  payload,
  targetEntity,
}: PipeAction): PipeAnswerPermissionCommand | undefined {
  if (!isJsonObjectValue(payload) || targetEntity?.id !== payload.prompt) {
    return undefined;
  }
  const { native, call, callFingerprint, decision, message } = payload;
  if (
    typeof native !== "string" ||
    typeof call !== "string" ||
    typeof callFingerprint !== "string" ||
    (decision !== "allow" && decision !== "deny")
  ) {
    return undefined;
  }
  return {
    id,
    kind: "answerPermission",
    requestId: native,
    toolUseId: call,
    fingerprint: callFingerprint,
    decision,
    ...(typeof message === "string" && { message }),
  };
}

function driverOutcomeOf(result: PipeControlOutcome): DriverOutcome {
  if (result.ok) {
    return { outcome: "applied" };
  }
  if (result.errorKind === "uncertain") {
    return { outcome: "uncertain" };
  }
  return { outcome: "refused", detail: result.reason };
}

export type { DriverOutcome };
export { controlFields, driverOutcomeOf, permissionCommandOf, promptOf };
