import type { AgentPromptMapping } from "@seatd/program/capabilities";
import type { Endpoint } from "@seatd/program/reactions";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Request } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

/** The verb of an action whose names hold no dot: a terminal's, an agent turn's or a subprogram's. */
function bareActionName(action: string): string {
  return action.slice(action.lastIndexOf(".") + 1);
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

function loweredContextOf(
  args: Record<string, JsonValue>,
  mapping: AgentPromptMapping,
  bare: string,
): JsonObject | undefined {
  const entries = Object.entries(args).filter(
    ([key]) => !(mapping.brief === undefined && key === mapping.briefField) && key !== "expectedSchema",
  );
  if (entries.length === 0) {
    return undefined;
  }
  if (bare === "prompt" && entries.length === 1 && entries[0]?.[0] === "context") {
    if (isJsonObjectValue(args.context)) {
      return args.context;
    }
    return undefined;
  }
  return Object.fromEntries(entries);
}

function loweredPromptPayloadOf(
  args: Record<string, JsonValue>,
  subject: string | undefined,
  options: { readonly mapping: AgentPromptMapping; readonly bare: string; readonly fallback: string },
): JsonObject {
  const { mapping, bare, fallback } = options;
  let fieldBrief: string | undefined;
  if (mapping.briefField !== undefined) {
    fieldBrief = stringOf(args[mapping.briefField]);
  }
  let brief: string;
  if (mapping.brief !== undefined && fieldBrief !== undefined && fieldBrief.length > 0) {
    brief = `${mapping.brief}\n\n${fieldBrief}`;
  } else {
    brief =
      [mapping.brief, fieldBrief, subject].find((value) => value !== undefined && value.length > 0) ??
      fallback;
  }
  const context = loweredContextOf(args, mapping, bare);
  let expectedSchema: JsonObject | undefined;
  if (isJsonObjectValue(args.expectedSchema)) {
    ({ expectedSchema } = args);
  } else if (isJsonObjectValue(mapping.expectedSchema)) {
    ({ expectedSchema } = mapping);
  }
  return {
    brief,
    ...(context !== undefined && { context }),
    ...(expectedSchema !== undefined && { expectedSchema }),
  };
}

function agentTurnPayloadOf(request: Request, endpoint?: Endpoint): JsonObject {
  const bare = bareActionName(request.action);
  const parsed: { subject?: string; arguments?: Record<string, JsonValue> } = JSON.parse(request.payload);
  const args = parsed.arguments ?? {};
  const mapping = endpoint?.prompts?.[bare];
  if (mapping !== undefined) {
    return loweredPromptPayloadOf(args, parsed.subject, { mapping, bare, fallback: request.action });
  }
  if (bare === "prompt") {
    return promptPayloadOf(args, parsed.subject, request.action);
  }
  const turnActionId = stringOf(args.turnActionId) ?? digest([request.run, request.operation]);
  if (bare === "steer") {
    return { turnActionId, guidance: stringOf(args.guidance) ?? parsed.subject ?? "" };
  }
  return { turnActionId, ...(typeof args.reason === "string" && { reason: args.reason }) };
}

function isPromptActionFor(actionName: string, endpoint?: Endpoint): boolean {
  const bare = bareActionName(actionName);
  return bare === "prompt" || (endpoint?.prompts !== undefined && Object.hasOwn(endpoint.prompts, bare));
}

export { agentTurnPayloadOf, isPromptActionFor };
