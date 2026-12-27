import type { Endpoint } from "@seatd/program/reactions";
import { isAdapterCatalog, isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";

type Catalog = Extract<PipeStreamV2Frame, { kind: "catalog" }>;
const AGENT_TURN_INTERFACE = "seatd/agent-turn@1";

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

export type { Catalog };
export { catalogOf, isAgentTurnCatalog };
