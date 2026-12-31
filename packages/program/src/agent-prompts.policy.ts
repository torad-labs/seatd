import { canonicalJsonObject, isFieldsObject } from "./agent-schema.policy.ts";
import { actionsOf } from "./capability-actions.policy.ts";
import type {
  AgentPromptMapping,
  ConfinementSpec,
  Endpoint,
  EndpointCatalog,
} from "./capability-data.types.ts";
import { type Fields, isToken } from "./expr.policy.ts";
import { byKey, compareKey, type Shape } from "./field-schema.policy.ts";
import type { CheckObjective } from "./program-data.types.ts";
import { isRecord, text } from "./schema.policy.ts";

interface AgentSandbox {
  readonly profile?: string;
  readonly deniedPaths?: readonly string[];
  readonly readOnlyRoots?: readonly string[];
  readonly readOnlyPaths?: readonly string[];
}

const DEFAULT_SANDBOX_PROFILE = "agent-sandbox";

const BUILTIN_PIPE_AGENT_CATALOGS: Readonly<Record<string, EndpointCatalog>> = {
  "pipe-agent:acp": { adapter: "agent-turn:acp", revision: "3" },
  "pipe-agent:agy": { adapter: "agent-turn:agy", revision: "3" },
  "pipe-agent:claude-stream": { adapter: "agent-turn:claude-stream", revision: "3" },
  "pipe-agent:codex": { adapter: "agent-turn:codex", revision: "3" },
};

const AGENT_TURN_NATIVE_ACTIONS: ReadonlySet<string> = new Set<string>(["prompt", "steer", "cancelTurn"]);

const FORBIDDEN_AGENT_ACTIONS: ReadonlySet<string> = new Set<string>([
  "drain",
  "initialize",
  "input",
  "interrupt",
  "interrupt_session",
  "launcherTakeover",
  "open",
  "permission",
  "program.cancel",
  "question",
  "reply_hook",
  "reply_mcp",
  "set_effort",
  "set_mode",
  "set_model",
  "stop_carried_task",
  "stop_task",
  "switchModel",
]);

function isBuiltInPipeAgentAdapter(adapter: string | undefined): boolean {
  return adapter !== undefined && Object.hasOwn(BUILTIN_PIPE_AGENT_CATALOGS, adapter);
}

function normalizeAbsoluteList(
  label: string,
  paths: readonly string[] | undefined,
): readonly string[] | undefined {
  if (paths === undefined) {
    return undefined;
  }
  if (!(Array.isArray(paths) && paths.every((entry) => text(entry) && entry.startsWith("/")))) {
    throw new Error(`Expected absolute isolate ${label}`);
  }
  const sorted = [...new Set(paths)].toSorted(compareKey);
  if (sorted.length === 0) {
    return undefined;
  }
  return sorted;
}

function buildSandboxConfinement(sandbox: AgentSandbox | undefined): ConfinementSpec | undefined {
  if (sandbox === undefined) {
    return undefined;
  }
  const profile = sandbox.profile ?? DEFAULT_SANDBOX_PROFILE;
  if (!text(profile)) {
    throw new Error("Expected a named isolate confinement profile");
  }
  const deniedPaths = normalizeAbsoluteList("deniedPaths", sandbox.deniedPaths);
  let mergedReadOnly: readonly string[] | undefined;
  if (sandbox.readOnlyRoots !== undefined || sandbox.readOnlyPaths !== undefined) {
    mergedReadOnly = [...(sandbox.readOnlyRoots ?? []), ...(sandbox.readOnlyPaths ?? [])];
  }
  const readOnlyPaths = normalizeAbsoluteList("readOnlyPaths", mergedReadOnly);
  return {
    provider: "isolate",
    profile,
    ...(deniedPaths !== undefined && { deniedPaths }),
    ...(readOnlyPaths !== undefined && { readOnlyPaths }),
  };
}

function validateBriefFieldValue(briefField: unknown, input?: Shape): string | undefined {
  if (briefField === undefined) {
    return undefined;
  }
  if (!isToken(briefField)) {
    throw new Error(`Expected a declared string input for agent briefField: ${String(briefField)}`);
  }
  if (input !== undefined && !(Object.hasOwn(input, briefField) && input[briefField] === "string")) {
    throw new Error(`Expected a declared string input for agent briefField: ${briefField}`);
  }
  return briefField;
}

function normalizeExpectedSchemaValue(actionName: string, expectedSchema: unknown): Fields | undefined {
  if (expectedSchema === undefined) {
    return undefined;
  }
  if (!isFieldsObject(expectedSchema)) {
    throw new Error(`Expected a JSON object expectedSchema for ${actionName}`);
  }
  return canonicalJsonObject(expectedSchema);
}

function validatePromptMapping(actionName: string, raw: unknown, input?: Shape): AgentPromptMapping {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => !["brief", "briefField", "expectedSchema"].includes(key))
  ) {
    throw new Error(`Invalid agent prompt mapping for ${actionName}`);
  }
  const { brief, briefField: rawBriefField, expectedSchema: rawSchema } = raw;
  if (brief !== undefined && !text(brief)) {
    throw new Error(`Expected non-empty agent prompt brief for ${actionName}`);
  }
  const briefField = validateBriefFieldValue(rawBriefField, input);
  if (brief === undefined && briefField === undefined && actionName !== "prompt") {
    throw new Error(`Expected brief or briefField for agent prompt action ${actionName}`);
  }
  const expectedSchema = normalizeExpectedSchemaValue(actionName, rawSchema);
  return {
    ...(brief !== undefined && { brief }),
    ...(briefField !== undefined && { briefField }),
    ...(expectedSchema !== undefined && { expectedSchema }),
  };
}

function pinPrompts(endpoint: Endpoint): Pick<Endpoint, "prompts"> {
  const { prompts, template, actions } = endpoint;
  if (prompts === undefined) {
    return {};
  }
  const isAgentEndpoint = template.io === "agent" || isBuiltInPipeAgentAdapter(template.adapter);
  if (!(isAgentEndpoint && isRecord(prompts)) || Object.keys(prompts).length === 0) {
    throw new Error("Expected agent prompt mappings on a conversational agent endpoint");
  }
  const pinned: Record<string, AgentPromptMapping> = {};
  for (const [name, raw] of Object.entries(prompts).toSorted(byKey)) {
    if (
      !(isToken(name) && actions.includes(name)) ||
      name === "steer" ||
      name === "cancelTurn" ||
      FORBIDDEN_AGENT_ACTIONS.has(name)
    ) {
      throw new Error(`Invalid mapped agent action: ${name}`);
    }
    pinned[name] = validatePromptMapping(name, raw);
  }
  return { prompts: pinned };
}

function checkPrompts(objective: CheckObjective): void {
  const effects = objective.contract?.effects ?? {};
  function checkEndpointPrompts(endpoint: Endpoint, names: readonly string[], prefix: string): void {
    for (const [name, raw] of Object.entries(endpoint.prompts ?? {})) {
      if (names.includes(name)) {
        const effect = effects[`${prefix}${name}`] ?? effects[name];
        if (effect !== undefined) {
          validatePromptMapping(name, raw, effect.input);
        }
      }
    }
  }
  if (objective.endpoint !== undefined) {
    checkEndpointPrompts(objective.endpoint, objective.endpoint.actions, "");
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint !== undefined) {
      checkEndpointPrompts(cap.endpoint, actionsOf(cap), `${cap.id}.`);
    }
  }
}

export type { AgentSandbox };
export {
  AGENT_TURN_NATIVE_ACTIONS,
  BUILTIN_PIPE_AGENT_CATALOGS,
  buildSandboxConfinement,
  checkPrompts,
  FORBIDDEN_AGENT_ACTIONS,
  isBuiltInPipeAgentAdapter,
  normalizeAbsoluteList,
  pinPrompts,
};
