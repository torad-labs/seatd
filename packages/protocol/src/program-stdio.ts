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

/** Keys come from a pinned launch. Action values never select the executable or a variable name. */
function programInput(mapping: unknown, args: unknown, denylist: readonly string[]): ProgramInput {
  if (!(isObject(args) && isObject(mapping))) {
    throw new Error("Expected a stdio mapping and action arguments");
  }
  function textOf(input: Readonly<Record<string, unknown>>, key: unknown): string {
    if (typeof key !== "string" || !Object.hasOwn(input, key) || typeof input[key] !== "string") {
      throw new Error("Expected a string for each mapped program input");
    }
    return input[key];
  }
  function word(input: Readonly<Record<string, unknown>>, key: unknown): string {
    const value = textOf(input, key);
    if (value.includes("\0")) {
      throw new Error("NUL is not valid in argv or environment values");
    }
    return value;
  }
  const { argv = [], env = {}, stdin = "json" } = mapping;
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
  return {
    stdin: bytes,
    argv: argv.map((key: unknown) => word(args, key)),
    env: Object.fromEntries(
      Object.entries(env).map(([key, source]) => {
        checkProgramEnv(key, denylist);
        return [key, word(args, source)];
      }),
    ),
  };
}

export { checkProgramEnv, programInput };
