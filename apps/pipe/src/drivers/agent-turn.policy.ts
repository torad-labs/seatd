import type { AdapterCatalog, Fields, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  AgentTurnActionClassification,
  AgentTurnCancelPayload,
  AgentTurnOutcome,
  AgentTurnPromptPayload,
  AgentTurnSteerPayload,
} from "./agent-turn.types.ts";
import {
  extractFencedJsonCandidates,
  matchesExpectedSchema,
  tryParseJsonObject,
} from "./agent-turn-schema.policy.ts";

const AGENT_TURN_INTERFACE = "seatd/agent-turn@1" as const;

const STRING_FIELD = { type: "string" } as const;
const OBJECT_FIELD = { type: "object" } as const;
const INTEGER_FIELD = { type: "integer" } as const;

const AGENT_TURN_ACTION_SCHEMAS: Readonly<Record<string, PayloadSchema>> = {
  prompt: {
    type: "object",
    required: ["brief"],
    properties: { brief: STRING_FIELD, context: OBJECT_FIELD, expectedSchema: OBJECT_FIELD },
  },
  steer: {
    type: "object",
    required: ["turnActionId", "guidance"],
    properties: { turnActionId: STRING_FIELD, guidance: STRING_FIELD },
  },
  cancelTurn: {
    type: "object",
    required: ["turnActionId"],
    properties: { turnActionId: STRING_FIELD, reason: STRING_FIELD },
  },
};

const AGENT_TURN_FACT_SCHEMAS: Readonly<Record<string, PayloadSchema>> = {
  "turn.started": {
    type: "object",
    required: ["id", "turnId", "generation"],
    properties: {
      id: STRING_FIELD,
      turnId: STRING_FIELD,
      generation: INTEGER_FIELD,
      model: STRING_FIELD,
      checkpoint: STRING_FIELD,
      session: STRING_FIELD,
    },
  },
  "turn.tool": {
    type: "object",
    required: ["id", "turnId", "call", "tool", "status"],
    properties: {
      id: STRING_FIELD,
      turnId: STRING_FIELD,
      call: STRING_FIELD,
      tool: STRING_FIELD,
      status: STRING_FIELD,
      summary: STRING_FIELD,
    },
  },
  "turn.output": {
    type: "object",
    required: ["id", "turnId", "text"],
    properties: { id: STRING_FIELD, turnId: STRING_FIELD, text: STRING_FIELD, kind: STRING_FIELD },
  },
  "turn.completed": {
    type: "object",
    required: ["id", "turnId", "outcome", "generation"],
    properties: {
      id: STRING_FIELD,
      turnId: STRING_FIELD,
      outcome: STRING_FIELD,
      generation: INTEGER_FIELD,
      model: STRING_FIELD,
      checkpoint: STRING_FIELD,
      session: STRING_FIELD,
      lastSteer: OBJECT_FIELD,
      result: OBJECT_FIELD,
      summary: STRING_FIELD,
      detail: STRING_FIELD,
      usage: OBJECT_FIELD,
    },
  },
  application: {
    type: "object",
    required: ["id", "receipt"],
    properties: { id: STRING_FIELD, receipt: OBJECT_FIELD },
  },
};

function classifyAgentTurnAction(name: string): AgentTurnActionClassification {
  if (name === "prompt" || name === "steer" || name === "cancelTurn") {
    return name;
  }
  return "unsupported";
}

/** The schema `name` alone, of those the inner adapter has. */
function onlyNamed(
  schemas: Readonly<Record<string, PayloadSchema>>,
  name: string,
): Readonly<Record<string, PayloadSchema>> {
  return Object.fromEntries(Object.entries(schemas).filter(([key]) => key === name));
}

function agentTurnCatalogOf(inner: AdapterCatalog): AdapterCatalog {
  const interfaces = [...inner.interfaces];
  if (!interfaces.includes(AGENT_TURN_INTERFACE)) {
    interfaces.push(AGENT_TURN_INTERFACE);
  }
  const evidenceKinds = [...inner.evidenceKinds];
  if (!evidenceKinds.includes("protocol")) {
    evidenceKinds.unshift("protocol");
  }
  return {
    adapter: `agent-turn:${inner.adapter}`,
    revision: inner.revision,
    interfaces,
    evidenceKinds,
    facts: { ...AGENT_TURN_FACT_SCHEMAS, ...onlyNamed(inner.facts, "session") },
    actions: { ...AGENT_TURN_ACTION_SCHEMAS, ...onlyNamed(inner.actions, "drain") },
  };
}

function parsePromptPayload(payload: Fields): AgentTurnPromptPayload | undefined {
  if (typeof payload.brief !== "string" || payload.brief.length === 0) {
    return undefined;
  }
  if (payload.context !== undefined && !isObject(payload.context)) {
    return undefined;
  }
  if (payload.expectedSchema !== undefined && !isObject(payload.expectedSchema)) {
    return undefined;
  }
  return {
    brief: payload.brief,
    ...(payload.context !== undefined && { context: payload.context }),
    ...(payload.expectedSchema !== undefined && { expectedSchema: payload.expectedSchema }),
  };
}

function parseSteerPayload(payload: Fields): AgentTurnSteerPayload | undefined {
  if (
    !isName(payload.turnActionId) ||
    typeof payload.guidance !== "string" ||
    payload.guidance.length === 0
  ) {
    return undefined;
  }
  return { turnActionId: payload.turnActionId, guidance: payload.guidance };
}

function parseCancelTurnPayload(payload: Fields): AgentTurnCancelPayload | undefined {
  if (!isName(payload.turnActionId)) {
    return undefined;
  }
  if (payload.reason !== undefined && typeof payload.reason !== "string") {
    return undefined;
  }
  return {
    turnActionId: payload.turnActionId,
    ...(payload.reason !== undefined && { reason: payload.reason }),
  };
}

function formatPromptText(prompt: AgentTurnPromptPayload): string {
  const parts: string[] = [prompt.brief];
  if (prompt.context !== undefined) {
    parts.push(`Context:\n${JSON.stringify(prompt.context)}`);
  }
  if (prompt.expectedSchema !== undefined) {
    parts.push(`Expected JSON schema:\n${JSON.stringify(prompt.expectedSchema)}`);
  }
  return parts.join("\n\n");
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function mapTurnOutcome(status: string, isCancelRequested: boolean): AgentTurnOutcome {
  if (status === "succeeded") {
    return "completed";
  }
  if (status === "interrupted" || isCancelRequested) {
    return "cancelled";
  }
  return "failed";
}

const MAX_BOUNDED_TEXT = 4096;

function boundText(text: string): string {
  return text.slice(0, MAX_BOUNDED_TEXT);
}

function parseStructuredResult(reply: string | null, expectedSchema?: Fields): Fields | undefined {
  if (reply === null) {
    return undefined;
  }
  const trimmed = reply.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (expectedSchema === undefined) {
    return { reply: boundText(reply) };
  }
  for (const candidate of [trimmed, ...extractFencedJsonCandidates(trimmed)]) {
    const parsed = tryParseJsonObject(candidate);
    if (parsed !== undefined && matchesExpectedSchema(parsed, expectedSchema)) {
      return parsed;
    }
  }
  return undefined;
}

export {
  AGENT_TURN_INTERFACE,
  agentTurnCatalogOf,
  boundText,
  classifyAgentTurnAction,
  formatPromptText,
  mapTurnOutcome,
  nonEmptyString,
  parseCancelTurnPayload,
  parsePromptPayload,
  parseSteerPayload,
  parseStructuredResult,
};
