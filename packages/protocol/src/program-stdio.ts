import { isObject } from "./pipe-interfaces-catalog.ts";
import { isDenied, isIsolatedEnvKey, isSeatdOwnKey } from "./seatd-environment.ts";
import { PROFILE_INTERPRETER_DENYLIST } from "./seatd-variables.ts";

const reserved =
  /^(?:PROGRAM_CLIENT$|PROGRAM_SNAPSHOT$|CLAUDE|ANTHROPIC_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|LISTEN_|BASH_ENV$|ENV$|SHELLOPTS$|NODE_PATH$|BUN_CONFIG_|PYTHONHOME$)/u;

function checkProgramEnv(name: string, denylist: readonly string[]): void {
  if (
    !isIsolatedEnvKey(name) ||
    isSeatdOwnKey(name) ||
    reserved.test(name) ||
    isDenied(name, PROFILE_INTERPRETER_DENYLIST) ||
    isDenied(name, denylist)
  ) {
    throw new Error(`Reserved or denied program environment variable: ${name}`);
  }
}

interface ProgramInput {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string;
}

type ProgramEnvPolicy =
  | readonly string[]
  | {
      readonly denylist: readonly string[];
      readonly hostEnv?: Readonly<Record<string, string | undefined>>;
    };

function textOf(input: Readonly<Record<string, unknown>>, key: unknown): string {
  if (typeof key !== "string" || !Object.hasOwn(input, key) || typeof input[key] !== "string") {
    throw new Error("Expected a string for each mapped program input");
  }
  return input[key];
}

function scalarWordOf(input: Readonly<Record<string, unknown>>, key: unknown): string {
  if (typeof key !== "string" || !Object.hasOwn(input, key)) {
    throw new Error("Expected a string, finite number or boolean for each mapped program input");
  }
  const value = input[key];
  if (typeof value === "string") {
    if (value.includes("\0")) {
      throw new Error("NUL is not valid in argv or environment values");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Expected a finite number for mapped program input");
    }
    if (Object.is(value, -0)) {
      return "0";
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    if (value) {
      return "true";
    }
    return "false";
  }
  throw new Error("Expected a string, finite number or boolean for each mapped program input");
}

function passthroughEnvOf(
  names: unknown,
  denylist: readonly string[],
  hostEnv: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  if (!Array.isArray(names)) {
    throw new Error("Invalid stdio envPassthrough mapping");
  }
  const env: Record<string, string> = {};
  for (const key of names) {
    if (typeof key !== "string") {
      throw new Error("Invalid stdio envPassthrough mapping");
    }
    checkProgramEnv(key, denylist);
    if (hostEnv !== undefined && Object.hasOwn(hostEnv, key)) {
      const inherited = hostEnv[key];
      if (typeof inherited === "string") {
        if (inherited.includes("\0")) {
          throw new Error("NUL is not valid in argv or environment values");
        }
        env[key] = inherited;
      }
    }
  }
  return env;
}

/** Keys come from a pinned launch. Action values never select the executable or a variable name. */
function programInput(mapping: unknown, args: unknown, policy: ProgramEnvPolicy): ProgramInput {
  if (!(isObject(args) && isObject(mapping))) {
    throw new Error("Expected a stdio mapping and action arguments");
  }
  let denylist: readonly string[];
  let hostEnv: Readonly<Record<string, string | undefined>> | undefined;
  if ("denylist" in policy) {
    ({ denylist, hostEnv } = policy);
  } else {
    denylist = policy;
  }
  const { argv = [], env = {}, envPassthrough = [], stdin = "json" } = mapping;
  if (!(Array.isArray(argv) && isObject(env))) {
    throw new Error("Invalid stdio argv or environment mapping");
  }
  let bytes = "";
  if (stdin === "json") {
    bytes = `${JSON.stringify(args)}\n`;
  } else if (isObject(stdin)) {
    bytes = textOf(args, stdin.field);
  } else if (stdin !== "none") {
    throw new Error("Invalid stdin mapping");
  }
  const resolvedEnv = passthroughEnvOf(envPassthrough, denylist, hostEnv);
  for (const [key, source] of Object.entries(env)) {
    checkProgramEnv(key, denylist);
    resolvedEnv[key] = scalarWordOf(args, source);
  }
  return {
    stdin: bytes,
    argv: argv.map((key: unknown) => scalarWordOf(args, key)),
    env: resolvedEnv,
  };
}

export type { ProgramEnvPolicy, ProgramInput };
export { checkProgramEnv, programInput };
