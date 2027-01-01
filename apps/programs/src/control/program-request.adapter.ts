import { isStateValue } from "@seatd/program/expr";
import { type Fields, type ProgramPlan, verifyBatch, verifyReactions } from "@seatd/program/reactions";
import { isRecord } from "@seatd/program/schema";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { type Command, IDENTIFIER, READABLE_RUN_ID } from "../composition/program-router.ts";
import { validateProgramInput } from "../run/initial.policy.ts";
import { commandProgram } from "./command-program.policy.ts";
import { requireBoundServices, requireFit } from "./program-frames.policy.ts";
import { resolveProgramData } from "./program-json.adapter.ts";

function isFieldsObject(value: unknown): value is Fields {
  return isRecord(value) && isStateValue(value);
}

const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set(["show", "inspect", "replay", "cursors"]);

function isValidRunId(action: unknown, id: unknown): id is string {
  if (typeof id !== "string") {
    return false;
  }
  if (typeof action === "string" && READ_ONLY_ACTIONS.has(action)) {
    return READABLE_RUN_ID.test(id);
  }
  return IDENTIFIER.test(id);
}

function parse(payload: JsonObject): Command {
  const { action, id } = payload;
  if (action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  if (action === "resetWorkspace" && typeof payload.workspace === "string" && payload.workspace.length > 0) {
    return { action, id: "", workspace: payload.workspace };
  }
  if (!isValidRunId(action, id)) {
    throw new Error("invalid run id");
  }
  const command = selected(payload, id);
  const { onHeld } = payload;
  if (onHeld === undefined) {
    return { onHeld: "ask", ...command };
  }
  if (onHeld !== "take" && onHeld !== "wait") {
    throw new Error('Expected onHeld to be "take" or "wait"');
  }
  return { ...command, onHeld };
}

function checkedPlan(payload: JsonObject): ProgramPlan {
  const { plan } = resolveProgramData(payload.plan, payload.objective);
  requireFit(plan);
  requireBoundServices(plan);
  return plan;
}

const ABSOLUTE_SIGNALS_PATH = /^\/[^\0]+$/u;

function parseSignalsPath(payload: JsonObject): string | undefined {
  const { signals } = payload;
  if (signals === undefined) {
    return undefined;
  }
  if (typeof signals !== "string" || !ABSOLUTE_SIGNALS_PATH.test(signals)) {
    throw new Error("Expected an absolute --signals SQLite path");
  }
  return signals;
}

function parseBatchCommand(payload: JsonObject, id: string): Command {
  const plan = checkedPlan(payload);
  const signals = parseSignalsPath(payload);
  return {
    action: "batch",
    id,
    plan,
    batch: verifyBatch(plan, payload.batch),
    ...(signals !== undefined && { signals }),
  };
}

function selected(payload: JsonObject, id: string): Command {
  const { action } = payload;
  if (action === "abandon" && typeof payload.slotId === "string" && typeof payload.originalRun === "string") {
    return { action, id, slotId: payload.slotId, originalRun: payload.originalRun };
  }
  if (action === "batch") {
    return parseBatchCommand(payload, id);
  }
  if (action === "project" && isJsonObjectValue(payload.projection)) {
    return {
      action,
      id,
      ...(typeof payload.slotId === "string" && { slotId: payload.slotId }),
      projection: JSON.parse(JSON.stringify(payload.projection)),
    };
  }
  if (action === "cursors") {
    return { action, id, ...(typeof payload.slotId === "string" && { slotId: payload.slotId }) };
  }
  if (
    typeof payload.slotId === "string" &&
    typeof action === "string" &&
    ["withdraw", "observe", "show", "replay"].includes(action)
  ) {
    return { ...follow(id, payload), slotId: payload.slotId };
  }
  if (action === "run") {
    return admission(id, payload);
  }
  return follow(id, payload);
}
function admission(id: string, payload: JsonObject): Command {
  if (payload.argv !== undefined) {
    if (payload.input !== undefined) {
      throw new Error("Raw command execution does not accept typed program input");
    }
    const candidate = commandProgram(payload);
    const plan = verifyReactions(candidate, candidate.objective);
    requireFit(plan);
    requireBoundServices(plan);
    return { action: "run", id, plan, subject: "", terminalSeat: id };
  }
  const { subject = "" } = payload;
  if (typeof subject !== "string") {
    throw new Error("Expected a program, launch objective and subject");
  }
  let inputFields: Fields | undefined;
  if (payload.input !== undefined) {
    const clonedInput: unknown = JSON.parse(JSON.stringify(payload.input));
    if (!isFieldsObject(clonedInput)) {
      throw new Error("Expected bounded JSON object for program input");
    }
    inputFields = clonedInput;
  }
  const signals = parseSignalsPath(payload);
  const plan = checkedPlan(payload);
  const validated = validateProgramInput(plan, { subject, inputFields });
  return {
    action: "run",
    id,
    plan,
    subject: validated.subject,
    ...(validated.inputFields !== undefined && { input: validated.inputFields }),
    ...(signals !== undefined && { signals }),
  };
}
function parseAwakeableOrKeyed(id: string, payload: JsonObject): Command | undefined {
  const { action } = payload;
  if (
    action === "awakeable" &&
    typeof payload.awakeableId === "string" &&
    isJsonObjectValue(payload.payload)
  ) {
    return {
      action: "awakeable",
      id,
      awakeable: {
        awakeableId: payload.awakeableId,
        payload: JSON.parse(JSON.stringify(payload.payload)),
        ...(typeof payload.callbackToken === "string" && { callbackToken: payload.callbackToken }),
      },
    };
  }
  if (
    action === "keyed" &&
    typeof payload.scope === "string" &&
    typeof payload.key === "string" &&
    typeof payload.event === "string" &&
    isJsonObjectValue(payload.payload)
  ) {
    const { eventId } = payload;
    if (
      eventId !== undefined &&
      (typeof eventId !== "string" || eventId.trim().length === 0 || eventId.indexOf("\0") >= 0)
    ) {
      throw new Error("Expected a nonempty source event ID");
    }
    return {
      action: "keyed",
      id,
      keyed: {
        ...(eventId !== undefined && { eventId }),
        scope: payload.scope,
        key: payload.key,
        event: payload.event,
        payload: JSON.parse(JSON.stringify(payload.payload)),
      },
    };
  }
  return undefined;
}
function follow(id: string, payload: JsonObject): Command {
  const { action } = payload;
  if (action === "observe" && isJsonObjectValue(payload.observation)) {
    return { action, id, observation: JSON.parse(JSON.stringify(payload.observation)) };
  }
  if (
    (action === "receipt" || action === "answer" || action === "reconcile" || action === "recover") &&
    isJsonObjectValue(payload.receipt)
  ) {
    return { action, id, receipt: JSON.parse(JSON.stringify(payload.receipt)) };
  }
  if ((action === "reconcile" || action === "recover") && payload.receipt === undefined) {
    return { action, id };
  }
  if (action === "take") {
    return { action, id, onHeld: "take" };
  }
  const structured = parseAwakeableOrKeyed(id, payload);
  if (structured !== undefined) {
    return structured;
  }
  if (
    action === "withdraw" ||
    action === "show" ||
    action === "inspect" ||
    action === "cancel" ||
    action === "archive" ||
    action === "replay"
  ) {
    return { action, id };
  }
  throw new Error("Unsupported program request");
}

export { parse };
