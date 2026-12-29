import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type {
  AdapterCatalog,
  Fields,
  PayloadSchema,
  TokenParts,
} from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type {
  AgentTurnActionClassification,
  AgentTurnCancelPayload,
  AgentTurnOutcome,
  AgentTurnPromptPayload,
  AgentTurnSteerPayload,
  AgentTurnUsage,
} from "./agent-turn.types.ts";

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return (
    typeof value === "object" &&
    Object.values(value).every((entry) => entry === undefined || isJsonValue(entry))
  );
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && isJsonValue(value);
}

const AGENT_TURN_INTERFACE = "seatd/agent-turn@1" as const;
const MAX_BOUNDED_TEXT = 4096;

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

/**
 * Raw launcher-control and session-hijack verbs that must never be reachable through the
 * managed `seatd/agent-turn@1` surface.
 */
const LAUNCHER_CONTROL_ACTIONS: ReadonlySet<string> = new Set(
  [
    "switchModel pipeSetModel desktopSetModel set_model set_effort set_mode",
    "open adopt replace register launcherTakeover interrupt_session stop_carried_task",
    "stop_task reply_mcp reply_hook permission question answer_prompt answer_question input interrupt",
  ]
    .join(" ")
    .split(" "),
);

function classifyAgentTurnAction(name: string): AgentTurnActionClassification {
  if (name === "prompt" || name === "steer" || name === "cancelTurn") {
    return name;
  }
  if (LAUNCHER_CONTROL_ACTIONS.has(name)) {
    return "launcher_control";
  }
  return "unsupported";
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
  const facts: Record<string, PayloadSchema> = { ...AGENT_TURN_FACT_SCHEMAS };
  for (const [name, schema] of Object.entries(inner.facts)) {
    if (name === "session") {
      facts.session = schema;
    }
  }
  const actions: Record<string, PayloadSchema> = { ...AGENT_TURN_ACTION_SCHEMAS };
  for (const [name, schema] of Object.entries(inner.actions)) {
    if (name === "drain") {
      actions.drain = schema;
    }
  }
  return {
    adapter: `agent-turn:${inner.adapter}`,
    revision: inner.revision,
    interfaces,
    evidenceKinds,
    facts,
    actions,
  };
}

function parsePromptPayload(payload: Fields): AgentTurnPromptPayload | undefined {
  if (typeof payload.brief !== "string" || payload.brief.length === 0) {
    return undefined;
  }
  if (payload.context !== undefined && !isJsonObject(payload.context)) {
    return undefined;
  }
  if (payload.expectedSchema !== undefined && !isJsonObject(payload.expectedSchema)) {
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

function boundText(text: string, maxChars: number = MAX_BOUNDED_TEXT): string {
  return text.slice(0, maxChars);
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

function parseStructuredResult(reply: string | null, expectedSchema?: JsonObject): JsonObject | undefined {
  if (reply === null) {
    return undefined;
  }
  const trimmed = reply.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (expectedSchema !== undefined) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isJsonObject(parsed)) {
        return parsed;
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      return { reply: boundText(reply) };
    }
  }
  return { reply: boundText(reply) };
}

function tokenPartsOf(value: unknown): TokenParts | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { input, output, cacheRead, cacheWritten } = value;
  if (
    typeof input === "number" &&
    typeof output === "number" &&
    typeof cacheRead === "number" &&
    typeof cacheWritten === "number"
  ) {
    return { input, output, cacheRead, cacheWritten };
  }
  return undefined;
}

/** The parts are of the whole quantity, so they are left out when some of it came with none. */
function addTurnUsage(earlier: AgentTurnUsage | undefined, next: AgentTurnUsage): AgentTurnUsage {
  if (earlier === undefined) {
    return next;
  }
  const { parts, ...counted } = next;
  const quantity = earlier.quantity + next.quantity;
  if (earlier.parts === undefined || parts === undefined) {
    return { ...counted, quantity };
  }
  return {
    ...counted,
    quantity,
    parts: {
      input: earlier.parts.input + parts.input,
      output: earlier.parts.output + parts.output,
      cacheRead: earlier.parts.cacheRead + parts.cacheRead,
      cacheWritten: earlier.parts.cacheWritten + parts.cacheWritten,
    },
  };
}

export {
  AGENT_TURN_ACTION_SCHEMAS,
  AGENT_TURN_FACT_SCHEMAS,
  AGENT_TURN_INTERFACE,
  addTurnUsage,
  agentTurnCatalogOf,
  boundText,
  classifyAgentTurnAction,
  formatPromptText,
  LAUNCHER_CONTROL_ACTIONS,
  MAX_BOUNDED_TEXT,
  mapTurnOutcome,
  nonEmptyString,
  parseCancelTurnPayload,
  parsePromptPayload,
  parseSteerPayload,
  parseStructuredResult,
  tokenPartsOf,
};
