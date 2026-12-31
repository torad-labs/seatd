import {
  type AgentSandbox,
  BUILTIN_PIPE_AGENT_CATALOGS,
  buildSandboxConfinement,
  FORBIDDEN_AGENT_ACTIONS,
  isBuiltInPipeAgentAdapter,
} from "./agent-prompts.policy.ts";
import { deriveOutcomeExpectedSchema } from "./agent-schema.policy.ts";
import type {
  AgentPromptMapping,
  BindingRule,
  Endpoint,
  EndpointCapability,
  EndpointCatalog,
  RealmPolicy,
} from "./capability-data.types.ts";
import type { Fields } from "./expr.policy.ts";
import { byKey, type SchemaRegistry, type Shape } from "./field-schema.policy.ts";
import { endpointOutcomes, type NativeOperation } from "./native-outcomes.policy.ts";
import type { ActionRetrySpec } from "./program-data.types.ts";
import { text } from "./schema.policy.ts";
import { bindingRules } from "./signal-profile.policy.ts";

type AgentProvider = "claude" | "codex" | "agy" | "acp";

interface AgentOperation extends NativeOperation {
  readonly input: Shape;
  readonly prompt?: string;
  readonly briefField?: string;
  readonly retry?: ActionRetrySpec;
}

type AgentOperations = Readonly<Record<string, AgentOperation>>;

interface AgentOptions<A extends AgentOperations = AgentOperations> {
  readonly provider?: AgentProvider;
  readonly cmd?: string | readonly string[];
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly workspace?: "isolated" | "shared";
  readonly mode?: "exclusive" | "partitioned";
  readonly sandbox?: AgentSandbox;
  readonly adapter?: string;
  readonly catalog?: EndpointCatalog;
  readonly cleanupMs?: number;
  readonly dependsOn?: readonly string[];
  readonly signals?: readonly BindingRule[];
  readonly realmPolicy?: RealmPolicy;
  readonly schemas?: SchemaRegistry;
  readonly actions: A;
}

const DEFAULT_AGENT_CLEANUP_MS = 5000;

const PROVIDER_DEFAULTS: Readonly<
  Record<AgentProvider, { readonly adapter: string; readonly defaultCmd: readonly string[] }>
> = {
  claude: {
    adapter: "pipe-agent:claude-stream",
    defaultCmd: ["claude", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
  },
  codex: { adapter: "pipe-agent:codex", defaultCmd: ["codex"] },
  agy: { adapter: "pipe-agent:agy", defaultCmd: ["agy"] },
  acp: { adapter: "pipe-agent:acp", defaultCmd: ["acp"] },
};

function resolveBriefField(id: string, actionName: string, operation: AgentOperation): string | undefined {
  if (operation.briefField !== undefined) {
    const { briefField } = operation;
    if (!(Object.hasOwn(operation.input, briefField) && operation.input[briefField] === "string")) {
      throw new Error(`${id}.${actionName}: expected briefField ${briefField} to name a string input`);
    }
    return briefField;
  }
  if (
    operation.prompt === undefined &&
    Object.hasOwn(operation.input, "brief") &&
    operation.input.brief === "string"
  ) {
    return "brief";
  }
  return undefined;
}

function expectedSchemaForSuccess(
  operation: AgentOperation,
  successOutcome: string | undefined,
  schemas: SchemaRegistry,
): Fields | undefined {
  if (successOutcome === undefined) {
    return undefined;
  }
  const successShape = operation.outcomes[successOutcome];
  if (successShape === undefined) {
    return undefined;
  }
  return deriveOutcomeExpectedSchema(successShape, schemas);
}

function validateTurnControlMapping(id: string, actionName: string, operation: AgentOperation): boolean {
  if (FORBIDDEN_AGENT_ACTIONS.has(actionName)) {
    throw new Error(`${id}: agent action ${actionName} is a reserved driver control`);
  }
  if (actionName === "steer" || actionName === "cancelTurn") {
    if (operation.prompt !== undefined || operation.briefField !== undefined) {
      throw new Error(`${id}.${actionName}: steer and cancelTurn do not accept prompt mappings`);
    }
    return true;
  }
  if (operation.prompt !== undefined && !text(operation.prompt)) {
    throw new Error(`${id}.${actionName}: expected non-empty prompt instruction`);
  }
  return false;
}

function buildPromptMappingForOperation(
  id: string,
  actionName: string,
  options: {
    readonly operation: AgentOperation;
    readonly successOutcome: string | undefined;
    readonly schemas: SchemaRegistry;
  },
): AgentPromptMapping | undefined {
  const { operation, successOutcome, schemas } = options;
  if (validateTurnControlMapping(id, actionName, operation)) {
    return undefined;
  }
  const briefField = resolveBriefField(id, actionName, operation);
  const expectedSchema = expectedSchemaForSuccess(operation, successOutcome, schemas);
  const isDefaultPrompt =
    actionName === "prompt" && operation.prompt === undefined && briefField === undefined;
  if (isDefaultPrompt && expectedSchema === undefined) {
    return undefined;
  }
  let { prompt: brief } = operation;
  if (brief === undefined && briefField === undefined) {
    brief = actionName;
  }
  return {
    ...(brief !== undefined && { brief }),
    ...(briefField !== undefined && { briefField }),
    ...(expectedSchema !== undefined && { expectedSchema }),
  };
}

function buildAgentPrompts(
  id: string,
  operations: AgentOperations,
  options: { readonly outcomes: NonNullable<Endpoint["outcomes"]>; readonly schemas: SchemaRegistry },
): Readonly<Record<string, AgentPromptMapping>> | undefined {
  const entries = Object.entries(operations).toSorted(byKey);
  if (entries.length === 0) {
    throw new Error(`${id}: expected at least one agent action`);
  }
  const prompts: Record<string, AgentPromptMapping> = {};
  for (const [actionName, operation] of entries) {
    const pair = options.outcomes[actionName];
    if (pair === undefined) {
      throw new Error(`${id}.${actionName}: agent actions require distinct success and failure outcomes`);
    }
    const mapping = buildPromptMappingForOperation(id, actionName, {
      operation,
      successOutcome: pair.success,
      schemas: options.schemas,
    });
    if (mapping !== undefined) {
      prompts[actionName] = mapping;
    }
  }
  if (Object.keys(prompts).length === 0) {
    return undefined;
  }
  return prompts;
}

function resolveAgentArgv(
  id: string,
  config: Pick<AgentOptions, "cmd" | "args">,
  defaultCmd: readonly string[],
): readonly string[] {
  const extra = config.args ?? [];
  if (config.cmd === undefined) {
    return [...defaultCmd, ...extra];
  }
  if (typeof config.cmd === "string") {
    if (config.cmd.length === 0) {
      throw new Error(`${id}: missing cmd`);
    }
    return [config.cmd, ...extra];
  }
  if (config.cmd.length === 0) {
    throw new Error(`${id}: missing cmd`);
  }
  return [...config.cmd, ...extra];
}

function buildAgentEndpoint(
  id: string,
  config: AgentOptions,
  providerSpec: { readonly adapter: string; readonly defaultCmd: readonly string[] },
): Endpoint {
  const adapter = config.adapter ?? providerSpec.adapter;
  const outcomes = endpointOutcomes(config.actions, false);
  const prompts = buildAgentPrompts(id, config.actions, { outcomes, schemas: config.schemas ?? {} });
  const confinement = buildSandboxConfinement(config.sandbox, "inherit");
  const catalog = config.catalog ?? BUILTIN_PIPE_AGENT_CATALOGS[adapter] ?? { adapter, revision: "1" };
  const isNativeAgent = config.adapter === undefined || isBuiltInPipeAgentAdapter(adapter);
  return {
    template: {
      id,
      argv: resolveAgentArgv(id, config, providerSpec.defaultCmd),
      cwd: config.cwd ?? process.cwd(),
      workspace: config.workspace ?? "isolated",
      adapter,
      ...(isNativeAgent && { io: "agent" }),
      ...(config.realmPolicy !== undefined && { realmPolicy: config.realmPolicy }),
    },
    catalog,
    actions: Object.keys(config.actions),
    cleanupMs: config.cleanupMs ?? DEFAULT_AGENT_CLEANUP_MS,
    ...(Object.keys(outcomes).length > 0 && { outcomes }),
    ...(prompts !== undefined && { prompts }),
    ...(confinement !== undefined && { confinement }),
    ...(config.signals !== undefined && { signals: bindingRules(id, config.signals, config.actions) }),
  };
}

function buildAgentDeclaration(id: string, config: AgentOptions): EndpointCapability {
  const providerName = config.provider ?? "acp";
  if (!Object.hasOwn(PROVIDER_DEFAULTS, providerName)) {
    throw new Error(`${id}: unsupported agent provider ${providerName}`);
  }
  return {
    id,
    kind: "pipe-agent",
    mode: config.mode ?? "exclusive",
    ...(config.dependsOn !== undefined && { dependsOn: config.dependsOn }),
    endpoint: buildAgentEndpoint(id, config, PROVIDER_DEFAULTS[providerName]),
  };
}

export type { AgentOperation, AgentOperations, AgentOptions, AgentProvider };
export { buildAgentDeclaration };
