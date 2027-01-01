import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { PipeControlPermissionAnswer, PipeControlQuestionAnnotation } from "./pipe-control-fields.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * Wire shapes carried over `pipeInput` for daemon-to-launcher pipe control commands (Desktop MCP
 * `set_session_model`, pipe-local `set_model`, stopping one task, and answering an `AskUserQuestion` or a request to
 * use a tool) and their outcomes.
 */

/** `child-seats-changed`: the launcher shows the seats its program starts, and its ask may be answered when they change. */
const PIPE_CONTROL_CAPABILITIES = [
  "desktop-set-model",
  "pipe-set-model",
  "answer-question",
  "child-seats-changed",
  "pipe-set-effort",
  "desktop-set-effort",
  "stop-task",
  "answer-permission",
] as const;
type PipeControlCapability = (typeof PIPE_CONTROL_CAPABILITIES)[number];

interface PipeDesktopSetModelCommand {
  readonly id: string;
  readonly kind: "desktopSetModel";
  readonly hostSession: string;
  readonly model: string;
}

interface PipeLocalSetModelCommand {
  readonly id: string;
  readonly kind: "pipeSetModel";
  readonly model: string;
}

/** The thinking effort to ask the seat's own program for, in the program's words. */
interface PipeLocalSetEffortCommand {
  readonly id: string;
  readonly kind: "pipeSetEffort";
  readonly effort: string;
}

/** The same level, set through Desktop's own session settings so Desktop keeps it. */
interface PipeDesktopSetEffortCommand {
  readonly id: string;
  readonly kind: "desktopSetEffort";
  readonly hostSession: string;
  readonly effort: string;
}

/** One background task of the seat's program to stop, by the program's own name for it, its turn left alone. */
interface PipeStopTaskCommand {
  readonly id: string;
  readonly kind: "stopTask";
  readonly task: string;
}

interface PipeAnswerQuestionCommand {
  readonly id: string;
  readonly kind: "answerQuestion";
  readonly toolUseId?: string | undefined;
  readonly answers?: Readonly<Record<string, string>> | undefined;
  readonly annotations?: Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined;
  readonly deny?: true | undefined;
  readonly message?: string | undefined;
}

/** Allows or denies one request to use a tool, named by its request, its tool call and that call's fingerprint. */
interface PipeAnswerPermissionCommand extends PipeControlPermissionAnswer {
  readonly id: string;
  readonly kind: "answerPermission";
}

type PipeControlCommand =
  | PipeAnswerPermissionCommand
  | PipeDesktopSetModelCommand
  | PipeLocalSetModelCommand
  | PipeLocalSetEffortCommand
  | PipeDesktopSetEffortCommand
  | PipeStopTaskCommand
  | PipeAnswerQuestionCommand;
/**
 * Why a control command failed: `transport`, it never reached what it was for, so nothing changed; `uncertain`, it
 * did reach it but no answer came in time, so it may still take effect; `refused`, it was answered no; `not-pending`,
 * the question it answers is no longer asked.
 */
type PipeControlOutcomeErrorKind = "transport" | "uncertain" | "not-pending" | "refused";

type PipeControlOutcome =
  | {
      readonly id: string;
      readonly ok: true;
      readonly via?: "desktop" | "pipe" | undefined;
      readonly note?: string | undefined;
      readonly requestId?: string | undefined;
      readonly toolUseId?: string | undefined;
      readonly behavior?: "allow" | "deny" | undefined;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly reason: string;
      readonly errorKind?: PipeControlOutcomeErrorKind | undefined;
    };

function isPipeControlCapability(value: unknown): value is PipeControlCapability {
  const names: readonly unknown[] = PIPE_CONTROL_CAPABILITIES;
  return names.includes(value);
}

function parseCapabilities(
  value: JsonValue | undefined,
): ParseResult<readonly PipeControlCapability[] | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!Array.isArray(value)) {
    return malformed("pipeInput capabilities must be an array");
  }
  const recognized: PipeControlCapability[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return malformed("pipeInput capabilities must contain strings");
    }
    if (isPipeControlCapability(entry) && !recognized.includes(entry)) {
      recognized.push(entry);
    }
  }
  return ok(recognized);
}

function parseOutcomeErrorKind(value: JsonValue | undefined): PipeControlOutcomeErrorKind | undefined {
  if (value === "transport" || value === "uncertain" || value === "not-pending" || value === "refused") {
    return value;
  }
  return undefined;
}

function parseSuccessOutcome(fields: JsonObject, id: string): ParseResult<PipeControlOutcome> {
  const { via, note, requestId, toolUseId, behavior } = fields;
  if (via !== undefined && via !== "desktop" && via !== "pipe") {
    return malformed("pipeInput controlResult via must be desktop or pipe");
  }
  if (behavior !== undefined && behavior !== "allow" && behavior !== "deny") {
    return malformed("pipeInput controlResult behavior must be allow or deny");
  }
  return ok({
    id,
    ok: true,
    ...(via !== undefined && { via }),
    ...(typeof note === "string" && { note }),
    ...(typeof requestId === "string" && { requestId }),
    ...(typeof toolUseId === "string" && { toolUseId }),
    ...(behavior !== undefined && { behavior }),
  });
}

function parsePipeControlOutcome(value: JsonValue | undefined): ParseResult<PipeControlOutcome | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed("pipeInput controlResult must be an object");
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    return malformed("pipeInput controlResult id must be a non-empty string");
  }
  if (value.ok === true) {
    return parseSuccessOutcome(value, value.id);
  }
  if (value.ok === false) {
    if (typeof value.reason !== "string" || value.reason.length === 0) {
      return malformed("pipeInput controlResult reason must be a non-empty string");
    }
    const errorKind = parseOutcomeErrorKind(value.errorKind);
    return ok({
      id: value.id,
      ok: false,
      reason: value.reason,
      ...(errorKind !== undefined && { errorKind }),
    });
  }
  return malformed("pipeInput controlResult ok must be a boolean");
}

function pipeControlOutcomeJson(outcome: PipeControlOutcome): JsonObject {
  if (!outcome.ok) {
    return {
      id: outcome.id,
      ok: false,
      reason: outcome.reason,
      ...(outcome.errorKind !== undefined && { errorKind: outcome.errorKind }),
    };
  }
  return {
    id: outcome.id,
    ok: true,
    ...(outcome.via !== undefined && { via: outcome.via }),
    ...(outcome.note !== undefined && { note: outcome.note }),
    ...(outcome.requestId !== undefined && { requestId: outcome.requestId }),
    ...(outcome.toolUseId !== undefined && { toolUseId: outcome.toolUseId }),
    ...(outcome.behavior !== undefined && { behavior: outcome.behavior }),
  };
}

export type { PipeControlQuestionAnnotation } from "./pipe-control-fields.ts";
export type {
  PipeAnswerPermissionCommand,
  PipeAnswerQuestionCommand,
  PipeControlCapability,
  PipeControlCommand,
  PipeControlOutcome,
  PipeControlOutcomeErrorKind,
  PipeDesktopSetEffortCommand,
  PipeDesktopSetModelCommand,
  PipeLocalSetEffortCommand,
  PipeLocalSetModelCommand,
  PipeStopTaskCommand,
};
export { PIPE_CONTROL_CAPABILITIES, parseCapabilities, parsePipeControlOutcome, pipeControlOutcomeJson };
