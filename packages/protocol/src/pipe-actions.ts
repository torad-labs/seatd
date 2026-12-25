import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonValue } from "./json-value.types.ts";
import { MAX_FRAME_BYTES, MAX_JSON_DEPTH, MAX_JSON_NODES } from "./limits.ts";
import type { ActionRequest, PipeAction, TargetEntity } from "./pipe-actions.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

const CONTROLS: ReadonlySet<string> = new Set([
  "interrupt",
  "stop_task",
  "answer_prompt",
  "answer_question",
  // A prompt may be waiting for a Desktop SDK tool or a connector readback while its entry is still unconfirmed, and
  // Desktop reads an app's page while the turn that opened it runs.
  "reply_mcp",
  "mcp_status",
  "mcp_read_resource",
  "cancel_work",
  "drain",
]);
const ENTITIES: ReadonlySet<string> = new Set(["turn", "prompt", "task", "config", "session"]);
const FIELDS: ReadonlySet<string> = new Set([
  "sender",
  "id",
  "source",
  "expectedGeneration",
  "expectedChild",
  "workId",
  "targetEntity",
  "class",
  "kind",
  "payload",
]);
const NAME_LIMIT = 512;

/** Whether an action of this kind goes past ordinary work that waits, since that work may be waiting for it. */
function isControlKind(kind: string): boolean {
  return CONTROLS.has(kind);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= NAME_LIMIT;
}
function isCounter(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
function isTarget(value: JsonValue | undefined): value is TargetEntity & JsonValue {
  return (
    isJsonObjectValue(value) &&
    isName(value.kind) &&
    ENTITIES.has(value.kind) &&
    isName(value.id) &&
    (value.expectedState === undefined || isName(value.expectedState)) &&
    Object.keys(value).every((key) => ["kind", "id", "expectedState"].includes(key))
  );
}
function isEnvelope(value: JsonValue): value is JsonValue & PipeAction {
  if (!(isJsonObjectValue(value) && isName(value.kind)) || value.payload === undefined) {
    return false;
  }
  let lane = "ordinary";
  if (isControlKind(value.kind)) {
    lane = "control";
  }
  return (
    value.class === lane &&
    isName(value.sender) &&
    isName(value.id) &&
    isName(value.source) &&
    isCounter(value.expectedChild) &&
    isCounter(value.expectedGeneration) &&
    (value.workId === undefined || isName(value.workId)) &&
    (value.kind !== "cancel_work" || isName(value.workId)) &&
    (value.targetEntity === undefined || isTarget(value.targetEntity)) &&
    Object.keys(value).every((key) => FIELDS.has(key))
  );
}

// JSON.parse accepts overflowing exponents. Never turn one into null in a receipt or digest.
function fits(root: JsonValue): boolean {
  let remaining = MAX_JSON_NODES;
  function visit(value: JsonValue, depth: number): boolean {
    remaining -= 1;
    if (remaining < 0 || depth > MAX_JSON_DEPTH) {
      return false;
    }
    if (typeof value === "number") {
      return Number.isFinite(value);
    }
    if (value === null || typeof value !== "object") {
      return true;
    }
    return Object.values(value).every((child: JsonValue) => visit(child, depth + 1));
  }
  return visit(root, 0) && new TextEncoder().encode(JSON.stringify(root)).length <= MAX_FRAME_BYTES;
}
function readPipeAction(value: JsonValue): ParseResult<PipeAction> {
  if (!(isEnvelope(value) && fits(value))) {
    return malformed("invalid pipe action");
  }
  return ok(value);
}
function readActionRequest(value: JsonValue): ParseResult<ActionRequest> {
  if (!(isJsonObjectValue(value) && isName(value.token)) || Object.keys(value).length !== 2) {
    return malformed("expected a token and one action or lookup");
  }
  const { token, lookup, action } = value;
  if (isJsonObjectValue(lookup) && isName(lookup.sender) && isName(lookup.id)) {
    return ok({ token, lookup: { sender: lookup.sender, id: lookup.id } });
  }
  if (action === undefined) {
    return malformed("missing action");
  }
  const parsed = readPipeAction(action);
  if (!parsed.ok) {
    return parsed;
  }
  return ok({ token, action: parsed.value });
}

export { isControlKind, readActionRequest, readPipeAction };
