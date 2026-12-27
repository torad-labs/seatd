import { isToken, MAX_ARRAY, MAX_KEYS } from "./expr.policy.ts";
import type { CheckObjective, Endpoint } from "./program-data.types.ts";
import { isRecord } from "./schema.policy.ts";
import type { Shape } from "./schema-v2.policy.ts";

interface StdioMapping {
  readonly stdin?: "json" | "none" | { readonly field: string };
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

type Operations = Readonly<Record<string, { readonly input: Shape; readonly stdio?: StdioMapping }>>;

function field(value: unknown, input?: Shape): string {
  if (!isToken(value) || (input && !(Object.hasOwn(input, value) && input[value] === "string"))) {
    throw new Error(`Expected a declared string input for stdio: ${String(value)}`);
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
  return { field: field(value.field, input) };
}

function mapping(value: unknown, input?: Shape): StdioMapping {
  if (!isRecord(value) || Object.keys(value).some((key) => !["stdin", "argv", "env"].includes(key))) {
    throw new Error("Invalid stdio mapping");
  }
  const { argv, env, stdin } = value;
  if (argv !== undefined && (!Array.isArray(argv) || argv.length > MAX_ARRAY)) {
    throw new Error("Expected an ordered list of argv fields");
  }
  if (env !== undefined && (!isRecord(env) || Object.keys(env).length > MAX_KEYS)) {
    throw new Error("Expected environment variable to input field mappings");
  }
  if (stdin === undefined && !argv?.length && !Object.keys(env ?? {}).length) {
    throw new Error("Empty stdio mapping");
  }
  return {
    ...(stdin !== undefined && { stdin: stdinOf(stdin, input) }),
    ...(argv && { argv: Array.from(argv, (key: unknown) => field(key, input)) }),
    ...(env && { env: Object.fromEntries(Object.entries(env).map(([name, key]) => [name, field(key, input)])) }),
  };
}

function stdioFor(operations: Operations, native: boolean): Pick<Endpoint, "stdio"> {
  const stdio: Record<string, StdioMapping> = {};
  for (const [name, operation] of Object.entries(operations)) {
    if (operation.stdio !== undefined) {
      if (!native) {
        throw new Error("Only native stdio actions accept input mappings");
      }
      stdio[name] = mapping(operation.stdio, operation.input);
    }
  }
  return Object.keys(stdio).length > 0 ? { stdio } : {};
}

function pinStdio(endpoint: Endpoint): Pick<Endpoint, "stdio"> {
  const { stdio, template, actions } = endpoint;
  if (stdio === undefined) {
    return {};
  }
  if (template.io !== "stdio" || template.adapter !== "stdio" || !isRecord(stdio) || !Object.keys(stdio).length) {
    throw new Error("Expected a native stdio action mapping");
  }
  return {
    stdio: Object.fromEntries(Object.entries(stdio).map(([name, value]) => {
      if (!isToken(name) || !actions.includes(name)) {
        throw new Error(`Unknown mapped action: ${name}`);
      }
      return [name, mapping(value)];
    })),
  };
}

/** Recheck imported plans against the independent effect schemas, not only the author's types. */
function checkStdio(objective: CheckObjective): void {
  const effects = objective.contract?.effects ?? {};
  function check(endpoint: Endpoint, names: readonly string[], prefix: string): void {
    for (const [name, raw] of Object.entries(endpoint.stdio ?? {})) {
      if (!names.includes(name)) {
        continue;
      }
      const effect = effects[prefix + name] ?? effects[name];
      if (!effect) {
        throw new Error(`Missing input contract for mapped action ${prefix}${name}`);
      }
      mapping(raw, effect.input);
    }
  }
  if (objective.endpoint) {
    check(objective.endpoint, objective.endpoint.actions, "");
  }
  for (const cap of objective.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      check(cap.endpoint, cap.kind === "service" ? cap.actions : cap.endpoint.actions, cap.id + ".");
    }
  }
}

export { checkStdio, pinStdio, type StdioMapping, stdioFor };
