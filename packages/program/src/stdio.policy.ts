import { BUILTIN_PIPE_AGENT_CATALOGS, isBuiltInPipeAgentAdapter } from "./agent-prompts.policy.ts";
import { actionsOf } from "./capability-actions.policy.ts";
import type { StdioMapping } from "./capability-data.types.ts";
import { isToken, MAX_ARRAY, MAX_KEYS } from "./expr.policy.ts";
import type { FieldSchema, Shape } from "./field-schema.policy.ts";
import type { CheckObjective, Endpoint } from "./program-data.types.ts";
import { isRecord } from "./schema.policy.ts";

type Operations = Readonly<Record<string, { readonly input: Shape; readonly stdio?: StdioMapping }>>;

const STDIO_MAPPING_KEYS: ReadonlySet<string> = new Set([
  "stdin",
  "argv",
  "env",
  "envPassthrough",
  "parseLastJsonLine",
]);

function isScalarFieldSchema(schema: FieldSchema | undefined): boolean {
  if (schema === "string" || schema === "number" || schema === "boolean") {
    return true;
  }
  if (isRecord(schema) && schema.kind === "literal") {
    return (
      typeof schema.value === "string" ||
      typeof schema.value === "number" ||
      typeof schema.value === "boolean"
    );
  }
  return false;
}

function stringField(value: unknown, input?: Shape): string {
  if (
    !isToken(value) ||
    (input !== undefined && !(Object.hasOwn(input, value) && input[value] === "string"))
  ) {
    throw new Error(`Expected a declared string input for stdio: ${String(value)}`);
  }
  return value;
}

function scalarField(value: unknown, input?: Shape): string {
  if (
    !isToken(value) ||
    (input !== undefined && !(Object.hasOwn(input, value) && isScalarFieldSchema(input[value])))
  ) {
    throw new Error(`Expected a declared scalar input for stdio: ${String(value)}`);
  }
  return value;
}

function stdinOf(value: unknown, input?: Shape): NonNullable<StdioMapping["stdin"]> {
  if (value === "json" || value === "none") {
    return value;
  }
  if (!isRecord(value) || Object.keys(value).length !== 1) {
    throw new Error("Expected json, none or one raw stdin field");
  }
  return { field: stringField(value.field, input) };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z_0-9]*$/u;

function passthroughOf(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_ARRAY) {
    throw new Error("Expected an ordered list of passthrough environment variables");
  }
  return Array.from(value, (entry: unknown) => {
    if (typeof entry !== "string" || !ENV_NAME.test(entry)) {
      throw new Error("Expected environment variable names in envPassthrough");
    }
    return entry;
  });
}

function validateMappingContainers(value: Readonly<Record<string, unknown>>): void {
  const { argv, env, parseLastJsonLine } = value;
  if (argv !== undefined && (!Array.isArray(argv) || argv.length > MAX_ARRAY)) {
    throw new Error("Expected an ordered list of argv fields");
  }
  if (env !== undefined && (!isRecord(env) || Object.keys(env).length > MAX_KEYS)) {
    throw new Error("Expected environment variable to input field mappings");
  }
  if (parseLastJsonLine !== undefined && typeof parseLastJsonLine !== "boolean") {
    throw new Error("Expected boolean parseLastJsonLine in stdio mapping");
  }
}

function mapping(value: unknown, input?: Shape): StdioMapping {
  if (!isRecord(value) || Object.keys(value).some((key) => !STDIO_MAPPING_KEYS.has(key))) {
    throw new Error("Invalid stdio mapping");
  }
  validateMappingContainers(value);
  const { argv, env, envPassthrough, parseLastJsonLine, stdin } = value;
  let passthrough: readonly string[] | undefined;
  if (envPassthrough !== undefined) {
    passthrough = passthroughOf(envPassthrough);
  }
  const isEmpty =
    stdin === undefined &&
    (!Array.isArray(argv) || argv.length === 0) &&
    (!isRecord(env) || Object.keys(env).length === 0) &&
    (passthrough === undefined || passthrough.length === 0) &&
    parseLastJsonLine === undefined;
  if (isEmpty) {
    throw new Error("Empty stdio mapping");
  }
  return {
    ...(stdin !== undefined && { stdin: stdinOf(stdin, input) }),
    ...(Array.isArray(argv) && { argv: Array.from(argv, (key: unknown) => scalarField(key, input)) }),
    ...(isRecord(env) && {
      env: Object.fromEntries(Object.entries(env).map(([name, key]) => [name, scalarField(key, input)])),
    }),
    ...(passthrough !== undefined && { envPassthrough: passthrough }),
    ...(typeof parseLastJsonLine === "boolean" && { parseLastJsonLine }),
  };
}

function stdioFor(operations: Operations, isNative: boolean): Pick<Endpoint, "stdio"> {
  const stdio: Record<string, StdioMapping> = {};
  for (const [name, operation] of Object.entries(operations)) {
    if (operation.stdio !== undefined) {
      if (!isNative) {
        throw new Error("Only native stdio actions accept input mappings");
      }
      stdio[name] = mapping(operation.stdio, operation.input);
    }
  }
  if (Object.keys(stdio).length === 0) {
    return {};
  }
  return { stdio };
}

function pinStdio(endpoint: Endpoint): Pick<Endpoint, "stdio"> {
  const { stdio, template, actions } = endpoint;
  if (stdio === undefined) {
    return {};
  }
  if (
    template.io !== "stdio" ||
    template.adapter !== "stdio" ||
    !isRecord(stdio) ||
    Object.keys(stdio).length === 0
  ) {
    throw new Error("Expected a native stdio action mapping");
  }
  return {
    stdio: Object.fromEntries(
      Object.entries(stdio).map(([name, value]) => {
        if (!(isToken(name) && actions.includes(name))) {
          throw new Error(`Unknown mapped action: ${name}`);
        }
        return [name, mapping(value)];
      }),
    ),
  };
}

/** Recheck imported plans against the independent effect schemas, not only the author's types. */
function checkStdio(objective: CheckObjective): void {
  const effects = objective.contract?.effects ?? {};
  function check(endpoint: Endpoint, names: readonly string[], prefix: string): void {
    for (const [name, raw] of Object.entries(endpoint.stdio ?? {})) {
      if (names.includes(name)) {
        const effect = effects[`${prefix}${name}`] ?? effects[name];
        if (!effect) {
          throw new Error(`Missing input contract for mapped action ${prefix}${name}`);
        }
        mapping(raw, effect.input);
      }
    }
  }
  if (objective.endpoint) {
    check(objective.endpoint, objective.endpoint.actions, "");
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      check(cap.endpoint, actionsOf(cap), `${cap.id}.`);
    }
  }
}

function withServiceStdio(provider: Endpoint | undefined, operations: Operations): Endpoint | undefined {
  const { stdio } = stdioFor(operations, provider?.template.io === "stdio");
  if (provider && stdio) {
    if (provider.stdio) {
      throw new Error("Specify stdio mappings on either the service or endpoint");
    }
    return { ...provider, stdio };
  }
  return provider;
}

function defaultCatalogFor(
  io: "stdio" | "jsonl" | "pty" | "agent" | undefined,
  customAdapter: string | undefined,
  resolvedAdapter: string,
): Endpoint["catalog"] {
  const resolvedIo = io ?? "stdio";
  const builtInAgent = BUILTIN_PIPE_AGENT_CATALOGS[resolvedAdapter];
  if ((io === undefined || resolvedIo === "agent") && builtInAgent !== undefined) {
    return { adapter: builtInAgent.adapter, revision: builtInAgent.revision };
  }
  if (customAdapter === undefined && (resolvedIo === "stdio" || resolvedIo === "jsonl")) {
    return { adapter: `seatd:${resolvedIo}`, revision: "1" };
  }
  return { adapter: resolvedAdapter, revision: "1" };
}

function resolvedLaunchIo(config: {
  readonly io?: "stdio" | "jsonl" | "pty" | "agent" | undefined;
  readonly adapter?: string | undefined;
}): "stdio" | "jsonl" | "pty" | "agent" {
  if (config.io !== undefined) {
    return config.io;
  }
  if (isBuiltInPipeAgentAdapter(config.adapter)) {
    return "agent";
  }
  return "stdio";
}

interface ResolvedLaunchTransport {
  readonly argv: readonly string[];
  readonly io: "stdio" | "jsonl" | "pty" | "agent";
  readonly adapter: string;
  readonly isNativeStdio: boolean;
  readonly hasTemplateIo: boolean;
}

function resolveLaunchTransport(
  id: string,
  config: {
    readonly cmd?: string | readonly string[] | undefined;
    readonly io?: "stdio" | "jsonl" | "pty" | "agent" | undefined;
    readonly adapter?: string | undefined;
  },
): ResolvedLaunchTransport {
  const { cmd } = config;
  if (cmd === undefined || cmd === "") {
    throw new Error(`${id}: missing cmd`);
  }
  const io = resolvedLaunchIo(config);
  const adapter =
    config.adapter ?? { stdio: "stdio", jsonl: "jsonl", agent: "pipe-agent:acp", pty: "terminal" }[io];
  const isNativeStdio = io === "stdio" && config.adapter === undefined;
  const isNativeAgent =
    io === "agent" && (config.adapter === undefined || isBuiltInPipeAgentAdapter(adapter));
  let argv = cmd;
  if (typeof argv === "string") {
    argv = [argv];
  }
  return {
    argv,
    io,
    adapter,
    isNativeStdio,
    hasTemplateIo: config.adapter === undefined || isNativeAgent,
  };
}

export {
  checkStdio,
  defaultCatalogFor,
  pinStdio,
  resolvedLaunchIo,
  resolveLaunchTransport,
  stdioFor,
  withServiceStdio,
};
