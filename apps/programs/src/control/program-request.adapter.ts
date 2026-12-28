import { verifyBatch, verifyReactions } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { type Command, IDENTIFIER } from "../composition/program-router.ts";
import { commandProgram } from "./command-program.policy.ts";
import { requireBoundServices, requireFit } from "./program-frames.policy.ts";

function parse(payload: JsonObject): Command {
  const { action, id } = payload;
  if (action === "list" || action === "inventory") {
    return { action, id: "" };
  }
  if (action === "resetWorkspace" && typeof payload.workspace === "string" && payload.workspace.length > 0) {
    return { action, id: "", workspace: payload.workspace };
  }
  if (typeof id !== "string" || !IDENTIFIER.test(id)) {
    throw new Error("invalid run id");
  }
  return selected(payload, id);
}
function parseBatchCommand(payload: JsonObject, id: string): Command {
  let { objective } = payload;
  if (objective === undefined && isJsonObjectValue(payload.plan)) {
    ({ objective } = payload.plan);
  }
  if (!isJsonObjectValue(objective)) {
    throw new Error("Expected a program, launch objective and batch manifest");
  }
  const plan = verifyReactions(payload.plan, JSON.parse(JSON.stringify(objective)));
  requireFit(plan);
  requireBoundServices(plan);
  return { action: "batch", id, plan, batch: verifyBatch(plan, payload.batch) };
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
    ["withdraw", "observe", "show", "replay", "project", "cursors"].includes(action)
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
    const candidate = commandProgram(payload);
    const plan = verifyReactions(candidate, candidate.objective);
    requireFit(plan);
    requireBoundServices(plan);
    return { action: "run", id, plan, subject: "", terminalSeat: id };
  }
  let { objective } = payload;
  if (objective === undefined && isJsonObjectValue(payload.plan)) {
    ({ objective } = payload.plan);
  }
  const { subject = "" } = payload;
  if (!isJsonObjectValue(objective) || typeof subject !== "string") {
    throw new Error("Expected a program, launch objective and subject");
  }
  const plan = verifyReactions(payload.plan, JSON.parse(JSON.stringify(objective)));
  requireFit(plan);
  requireBoundServices(plan);
  return { action: "run", id, plan, subject };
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
