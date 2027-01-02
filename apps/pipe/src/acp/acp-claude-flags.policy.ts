import type { ToolRules } from "./acp.types.ts";

/*
 * The values of the flags Desktop gives `claude`, collected once for everyone who reads them: the translator, which
 * runs the session they name (`acp-args.policy.ts`), and the launcher that starts it, which hands that session on at
 * a clear (`../pipe/pipe-model-switch.policy.ts`). Read in two ways, the launcher could hand on a session other than
 * the one its translator recorded its commands for, so what a launch says of its session is read here and nowhere
 * else (`sessionSelectorsOf`).
 */

const ADD_DIR_FLAG = "--add-dir";
const MCP_CONFIG_FLAG = "--mcp-config";
const STAND_IN_FLAG = "--stands-in-for";
const RESUME_FLAG = "--resume";
const SESSION_ID_FLAG = "--session-id";
/** The flag Desktop qualifies a resume with to begin another session from the one it names. */
const FORK_FLAG = "--fork-session";
/** The last message a fork keeps of the session it begins from: how Desktop rewinds a session by starting it again. */
const RESUME_AT_FLAG = "--resume-session-at";
const ALLOWED_FLAGS = ["--allowedTools", "--allowed-tools"];
const REFUSED_FLAGS = ["--disallowedTools", "--disallowed-tools"];
const FLAG_VALUE_STEP = 2;
const VALUE_FLAGS = new Set([
  "--settings",
  "--managed-settings",
  "--model",
  RESUME_FLAG,
  SESSION_ID_FLAG,
  "--permission-mode",
  "--effort",
  MCP_CONFIG_FLAG,
  ADD_DIR_FLAG,
  STAND_IN_FLAG,
  RESUME_AT_FLAG,
  ...ALLOWED_FLAGS,
  ...REFUSED_FLAGS,
]);
const VARIADIC_FLAGS = new Set([ADD_DIR_FLAG, MCP_CONFIG_FLAG, ...ALLOWED_FLAGS, ...REFUSED_FLAGS]);
const BETWEEN_RULES = /[\s,]/u;

/**
 * Takes the values the flag at `at` was given. A flag that takes one value and is the last argument was given, with
 * nothing: that is kept as a value that is empty, never as a flag that was left out.
 */
function takeFlagValues(args: readonly string[], at: number, list: string[]): number {
  const arg = args[at] ?? "";
  const eq = arg.indexOf("=");
  if (eq !== -1) {
    list.push(arg.slice(eq + 1));
    return at + 1;
  }
  if (!VARIADIC_FLAGS.has(arg)) {
    list.push(args[at + 1] ?? "");
    return at + FLAG_VALUE_STEP;
  }
  let cursor = at + 1;
  while (cursor < args.length) {
    const candidate = args[cursor] ?? "";
    if (candidate.startsWith("-")) {
      break;
    }
    list.push(candidate);
    cursor += 1;
  }
  return cursor;
}

function lastNonBlank(values: readonly string[] | undefined): string | undefined {
  const last = values?.at(-1);
  if (last === undefined || last.trim().length === 0) {
    return undefined;
  }
  return last;
}

/** Every value given to each flag that takes one, in the order given. */
function collectFlagValues(args: readonly string[]): Map<string, string[]> {
  const collected = new Map<string, string[]>();
  let at = 0;
  while (at < args.length) {
    const arg = args[at] ?? "";
    const eq = arg.indexOf("=");
    let name = arg;
    if (eq !== -1) {
      name = arg.slice(0, eq);
    }
    if (VALUE_FLAGS.has(name)) {
      const list = collected.get(name) ?? [];
      collected.set(name, list);
      at = takeFlagValues(args, at, list);
    } else {
      at += 1;
    }
  }
  return collected;
}

/** The rules the flags were given. A comma or a space ends one, save inside its own brackets. */
function rulesOf(collected: ReadonlyMap<string, readonly string[]>, flags: readonly string[]): string[] {
  const rules: string[] = [];
  let rule = "";
  let depth = 0;
  for (const letter of `${flags.flatMap((flag) => collected.get(flag) ?? []).join(",")},`) {
    if (letter === "(") {
      depth += 1;
    } else if (letter === ")") {
      depth = Math.max(0, depth - 1);
    }
    if (depth > 0 || !BETWEEN_RULES.test(letter)) {
      rule += letter;
    } else {
      rules.push(rule);
      rule = "";
    }
  }
  return rules.filter((text) => text !== "");
}

/** What the launch says of tools; nothing when it says nothing. */
function toolRulesIn(collected: ReadonlyMap<string, readonly string[]>): ToolRules | undefined {
  const rules = { allowed: rulesOf(collected, ALLOWED_FLAGS), refused: rulesOf(collected, REFUSED_FLAGS) };
  if (rules.allowed.length + rules.refused.length === 0) {
    return undefined;
  }
  return rules;
}

/** What a launch's arguments say of the session it runs. */
interface SessionSelectors {
  /** The session `--resume` names: the last value given, as `claude` reads a flag given twice. */
  readonly resume: string | undefined;
  /** The session `--session-id` names, read the same way. */
  readonly sessionId: string | undefined;
  /** `--resume` was given two values that differ: the launch names no one session it goes on with. */
  readonly isResumeContested: boolean;
  /**
   * `--resume` was given, at least once, with no session it names: empty, blank, or with nothing after it. A selector
   * that was given and cannot be used is not one that was left out: the launch was told to go on with a session, and
   * which is not known.
   */
  readonly isResumeUnusable: boolean;
  /** `--fork-session` is among them: the launch begins another session from the one it names. */
  readonly isFork: boolean;
}

/** The same, from values already collected of `args`. */
function selectorsIn(
  collected: ReadonlyMap<string, readonly string[]>,
  args: readonly string[],
): SessionSelectors {
  const resumes = collected.get(RESUME_FLAG);
  return {
    resume: lastNonBlank(resumes),
    sessionId: lastNonBlank(collected.get(SESSION_ID_FLAG)),
    isResumeContested: new Set(resumes).size > 1,
    isResumeUnusable: resumes?.some((value) => value.trim().length === 0) === true,
    isFork: args.includes(FORK_FLAG),
  };
}

/** The session a launch's arguments name, and whether they name it in a way that hands nothing on. */
function sessionSelectorsOf(args: readonly string[]): SessionSelectors {
  return selectorsIn(collectFlagValues(args), args);
}

export type { SessionSelectors };
export {
  ADD_DIR_FLAG,
  collectFlagValues,
  lastNonBlank,
  MCP_CONFIG_FLAG,
  RESUME_AT_FLAG,
  STAND_IN_FLAG,
  selectorsIn,
  sessionSelectorsOf,
  takeFlagValues,
  toolRulesIn,
};
