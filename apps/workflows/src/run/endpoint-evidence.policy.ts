import type { Endpoint, Fields } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { matchesReceipt } from "./proposal-issue.policy.ts";
import type { Receipt, Request } from "./reactions.policy.ts";
import { digest, isSafeFieldKey, isStateFieldValue } from "./values.policy.ts";

type Catalog = Extract<PipeStreamV2Frame, { kind: "catalog" }>;
const AGENT_TURN_INTERFACE = "seatd/agent-turn@1";

interface AgentTurnObservation {
  readonly kind: "turn.started" | "turn.tool" | "turn.output" | "turn.completed";
  readonly payload: JsonObject;
}

function envelope(value: unknown, field: string): boolean {
  if (!(isObject(value) && Array.isArray(value.required) && isObject(value.properties))) {
    return false;
  }
  const { id } = value.properties;
  const nested = value.properties[field];
  return (
    value.required.length === 2 &&
    value.required.includes("id") &&
    value.required.includes(field) &&
    isObject(id) &&
    id.type === "string" &&
    isObject(nested) &&
    nested.type === "object"
  );
}

function isAgentTurnCatalog(frame: Catalog): boolean {
  return frame.interfaces.includes(AGENT_TURN_INTERFACE);
}

function agentTurnActionSchema(value: unknown): boolean {
  return (
    isObject(value) && value.type === "object" && Array.isArray(value.required) && isObject(value.properties)
  );
}

function catalogOf(endpoint: Endpoint, frame: PipeStreamV2Frame): Catalog {
  const expected = endpoint.catalog;
  if (
    frame.kind !== "catalog" ||
    !isAdapterCatalog(frame) ||
    frame.adapter !== expected.adapter ||
    frame.revision !== expected.revision ||
    !frame.evidenceKinds.includes("protocol") ||
    !envelope(frame.facts.application, "receipt")
  ) {
    throw new Error("Endpoint catalog does not provide the required actions and application fact");
  }
  if (endpoint.template.io === "agent" && !isAgentTurnCatalog(frame)) {
    throw new Error("Expected a conversational agent binding");
  }
  if (isAgentTurnCatalog(frame)) {
    const hasActions = endpoint.actions.every((name) => agentTurnActionSchema(frame.actions[name]));
    const hasFacts = isObject(frame.facts["turn.started"]) && isObject(frame.facts["turn.completed"]);
    if (!(hasActions && hasFacts)) {
      throw new Error("Agent-turn catalog does not provide required actions and turn facts");
    }
    return frame;
  }
  if (!endpoint.actions.every((name) => envelope(frame.actions[name], "request"))) {
    throw new Error("Endpoint catalog does not provide the required actions and application fact");
  }
  return frame;
}

function isReceipt(value: unknown, request: Request): value is Receipt {
  if (!isObject(value)) {
    return false;
  }
  const { fields, findings } = value;
  return (
    matchesReceipt(request, value) &&
    (fields === undefined ||
      (isObject(fields) &&
        Object.entries(fields).every(([key, field]) => isSafeFieldKey(key) && isStateFieldValue(field)))) &&
    (findings === undefined ||
      (isObject(findings) && Object.values(findings).every((flag) => typeof flag === "boolean")))
  );
}

function mapTurnOutcome(outcome: string): "turn.completed" | "check.unknown" | "turn.failed" {
  if (outcome === "completed") {
    return "turn.completed";
  }
  if (outcome === "cancelled") {
    return "check.unknown";
  }
  return "turn.failed";
}

const TURN_METADATA = new Set([
  "model", "checkpoint", "session", "summary", "turnId", "turnOutcome", "usageQuantity",
  "assisted", "steerAction", "steerActor",
]);

function turnFields(result: unknown): Record<string, Fields[string]> {
  const fields: Record<string, Fields[string]> = {};
  if (isObject(result)) {
    for (const [key, entry] of Object.entries(result)) {
      if (!TURN_METADATA.has(key) && isSafeFieldKey(key) && isStateFieldValue(entry)) {
        fields[key] = entry;
      }
    }
  }
  return fields;
}

function agentTurnReceiptOf(value: unknown, request: Request, started?: JsonObject): Receipt | undefined {
  if (
    !isObject(value) ||
    typeof value.application !== "string" ||
    value.application.length === 0 ||
    (value.outcome !== "completed" && value.outcome !== "cancelled" && value.outcome !== "failed") ||
    value.generation !== request.binding.generation ||
    started?.turnId !== value.turnId ||
    (request.ticket !== undefined && value.served !== request.ticket.revision) ||
    typeof value.turnId !== "string"
  ) {
    return undefined;
  }
  const fields = turnFields(value.result);
  if (value.lastSteer !== undefined) {
    const steer = value.lastSteer;
    if (!isObject(steer) || typeof steer.actor !== "string" || typeof steer.action !== "string") {
      return undefined;
    }
    fields.assisted = true;
    fields.steerAction = steer.action;
    fields.steerActor = steer.actor;
  }
  fields.turnId = value.turnId;
  fields.turnOutcome = value.outcome;
  for (const key of ["model", "checkpoint", "session", "summary"]) {
    if (typeof value[key] === "string") {
      fields[key] = value[key];
    }
  }
  if (isObject(value.usage) && typeof value.usage.quantity === "number") {
    fields.usageQuantity = value.usage.quantity;
  }
  return {
    request,
    application: value.application,
    outcome: mapTurnOutcome(value.outcome),
    fields,
    ...(request.ticket && { served: request.ticket.revision }),
  };
}

function bareActionName(action: string): string {
  return action.slice(action.indexOf(".") + 1);
}

function payloadOf(request: Request): { id: string; request: JsonObject } {
  const id = digest([request.run, request.operation]);
  const { ticket, ...body } = request;
  return { id, request: { ...body, binding: { ...body.binding }, ...(ticket && { ticket: { ...ticket } }) } };
}

function stringOf(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function promptPayloadOf(
  args: Record<string, JsonValue>,
  subject: string | undefined,
  fallback: string,
): JsonObject {
  const brief =
    [stringOf(args.brief), subject].find((value) => value !== undefined && value.length > 0) ?? fallback;
  return {
    brief,
    ...(isJsonObjectValue(args.context) && { context: args.context }),
    ...(isJsonObjectValue(args.expectedSchema) && { expectedSchema: args.expectedSchema }),
  };
}

function agentTurnPayloadOf(request: Request): JsonObject {
  const bare = bareActionName(request.action);
  const parsed: { subject?: string; arguments?: Record<string, JsonValue> } = JSON.parse(request.payload);
  const args = parsed.arguments ?? {};
  if (bare === "prompt") {
    return promptPayloadOf(args, parsed.subject, request.action);
  }
  const turnActionId = stringOf(args.turnActionId) ?? digest([request.run, request.operation]);
  if (bare === "steer") {
    return { turnActionId, guidance: stringOf(args.guidance) ?? parsed.subject ?? "" };
  }
  return { turnActionId, ...(typeof args.reason === "string" && { reason: args.reason }) };
}

function isTurnFactKind(name: string): name is AgentTurnObservation["kind"] {
  return (
    name === "turn.started" || name === "turn.tool" || name === "turn.output" || name === "turn.completed"
  );
}

/** An action, its transport outcome and a native application fact are separate records. */
class Evidence {
  readonly request: Request;
  readonly sender: string;
  readonly id: string;
  readonly catalog: Catalog;
  readonly isAgentTurn: boolean;
  readonly turnFacts: AgentTurnObservation[] = [];
  admitted: boolean;
  applied: boolean;
  result?: Receipt;

  constructor(request: Request, sender: string, catalog: Catalog) {
    this.request = request;
    this.admitted = false;
    this.applied = false;
    this.sender = sender;
    this.id = payloadOf(request).id;
    this.catalog = catalog;
    this.isAgentTurn = isAgentTurnCatalog(catalog);
  }

  observe(frame: PipeStreamV2Frame): void {
    if (frame.kind === "fact" && frame.payload.id === this.id) {
      this.observeFact(frame);
    }
    if (frame.kind === "action" && frame.actionId === this.id) {
      this.observeAction(frame);
    }
    if (frame.kind === "outcome" && frame.actionId === this.id) {
      if (!(this.admitted && ["accepted", "uncertain", "entered", "applied"].includes(frame.status))) {
        throw new Error("Unconfirmed endpoint transport");
      }
      this.applied ||= frame.status === "applied";
    }
  }

  private observeFact(frame: Extract<PipeStreamV2Frame, { kind: "fact" }>): void {
    if (frame.fact === "application") {
      this.application(frame);
      return;
    }
    if (this.isAgentTurn && isTurnFactKind(frame.fact)) {
      if (
        !this.admitted || frame.evidence !== "protocol" ||
        frame.factId === undefined || frame.revision !== this.catalog.revision ||
        typeof frame.payload.turnId !== "string" || frame.payload.turnId.length === 0 ||
        (frame.fact === "turn.started" && frame.payload.generation !== this.request.binding.generation) ||
        (this.turnFacts.length > 0 && frame.payload.turnId !== this.turnFacts[0]?.payload.turnId)
      ) {
        throw new Error("Conflicting endpoint turn evidence");
      }
      this.turnFacts.push({ kind: frame.fact, payload: frame.payload });
    }
  }

  private observeAction(frame: Extract<PipeStreamV2Frame, { kind: "action" }>): void {
    const expectedAction = bareActionName(this.request.action);
    let expectedArgs: JsonObject = payloadOf(this.request);
    if (this.isAgentTurn) {
      expectedArgs = agentTurnPayloadOf(this.request);
    }
    if (
      this.admitted ||
      frame.sender !== this.sender ||
      (frame.action !== this.request.action && frame.action !== expectedAction) ||
      JSON.stringify(frame.args) !== JSON.stringify(expectedArgs)
    ) {
      throw new Error("Conflicting endpoint action");
    }
    this.admitted = true;
  }

  private application(frame: Extract<PipeStreamV2Frame, { kind: "fact" }>): void {
    const { receipt } = frame.payload;
    if (
      !this.admitted ||
      frame.evidence !== "protocol" ||
      frame.factId === undefined ||
      frame.revision !== this.catalog.revision
    ) {
      throw new Error("Conflicting endpoint application evidence");
    }
    let resolved: Receipt | undefined;
    if (this.isAgentTurn) {
      const started = this.turnFacts.find((entry) => entry.kind === "turn.started");
      resolved = agentTurnReceiptOf(receipt, this.request, started?.payload);
    } else if (isReceipt(receipt, this.request)) {
      resolved = receipt;
    }
    if (
      resolved === undefined ||
      (this.result !== undefined && JSON.stringify(this.result) !== JSON.stringify(resolved))
    ) {
      throw new Error("Conflicting endpoint application evidence");
    }
    this.result = resolved;
  }

  confirmed(transport: ActionReceipt): Receipt | undefined {
    if (
      transport.id !== this.id ||
      transport.sender !== this.sender ||
      transport.generation !== this.request.binding.generation ||
      !["accepted", "uncertain", "entered", "applied"].includes(transport.outcome)
    ) {
      throw new Error("Wrong endpoint transport receipt");
    }
    if (this.isAgentTurn || (this.applied && transport.outcome === "applied")) {
      return this.result;
    }
    return undefined;
  }
}

export type { AgentTurnObservation };
export { agentTurnPayloadOf, bareActionName, catalogOf, Evidence, isAgentTurnCatalog, payloadOf };
