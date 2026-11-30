import { stripChildCredentials } from "../child-credentials.policy.ts";

/*
 * The environment a SessionStart hook hands on through `CLAUDE_ENV_FILE`, and what a child of the bridge is given of
 * it. A hook writes `KEY=VALUE` or `export KEY=VALUE` lines, which Claude Code sources as shell; a value is one shell
 * word, plain or quoted (`'…'` with `'\''` inside, `"…"` with backslash escapes, either spanning lines), taken
 * literally with no expansion; a line that is not one whole assignment is skipped, and a later one wins. Any child (`agy`, every hook) gets the parent's environment and the hooks' exports, each stripped of the
 * translator's credentials on its own before they are merged: a hook could name another variable in
 * `CLAUDE_CODE_HOST_AUTH_ENV_VAR`, and merging first would make the strip spare the one the parent's selector names.
 * What hooks add also passes the seats' environment denylist (`SEATD_ENV_DENYLIST`, default `LD_*`, `DYLD_*`,
 * `BASH_FUNC_*`; 21-pty-server.md), read from the translator's own environment, so a hook's export never preloads a
 * library into `agy` or a later hook; and never sets `CLAUDE_ENV_FILE` or `CLAUDE_PROJECT_DIR`, which the bridge sets.
 * The seats' copy of the denylist is the daemon's (`features/seats/spawn-env.policy.ts`), which an app may not import.
 */

type ChildEnv = Readonly<Record<string, string | undefined>>;

const HOST_AUTH_SELECTOR = "CLAUDE_CODE_HOST_AUTH_ENV_VAR";
const DENYLIST_SETTING = "SEATD_ENV_DENYLIST";
const DEFAULT_ENV_DENYLIST: readonly string[] = ["LD_*", "DYLD_*", "BASH_FUNC_*"];
/** Set by the bridge for each hook, never taken from one. */
const BRIDGE_HOOK_KEYS: ReadonlySet<string> = new Set(["CLAUDE_ENV_FILE", "CLAUDE_PROJECT_DIR"]);
const PREFIX_MARK = "*";
const ASSIGNMENT_HEAD = /[ \t]*(?:export[ \t]+)?(?<key>[A-Za-z_]\w*)=/uy;
const WORD_PART =
  /'(?<single>[^']*)'|"(?<double>(?:[^"\\]|\\[\s\S])*)"|\\(?<escaped>[\s\S])|(?<plain>[^\s"'\\]+)/uy;
const DOUBLE_QUOTED_ESCAPE = /\\(?<kept>[\\"$`])/gu;
/** What may follow a value on its line: blanks, a comment, then the line's end. */
const TRAILER = /[ \t]*(?:#[^\r\n]*)?(?:\r\n|\r|\n|$)/uy;
const LINE_END = /\r\n|\r|\n/gu;

function partTextOf(groups: Readonly<Record<string, string | undefined>>): string {
  if (groups.single !== undefined) {
    return groups.single;
  }
  if (groups.double !== undefined) {
    return groups.double.replaceAll(DOUBLE_QUOTED_ESCAPE, "$<kept>");
  }
  return groups.escaped ?? groups.plain ?? "";
}

/** Where the line holding `at` ends, past its line break. */
function nextLineOf(text: string, at: number): number {
  const ending = new RegExp(LINE_END.source, "gu");
  ending.lastIndex = at;
  const found = ending.exec(text);
  if (found === null) {
    return text.length;
  }
  return found.index + found[0].length;
}

/**
 * The assignment starting the line at `lineStart`, read as the shell reads it: a quoted value may span lines, and
 * the value must end its line (or meet a comment). Where reading goes next; no assignment when the line holds none,
 * holds more than one word after `=`, or leaves a quote open.
 */
function assignmentAt(
  text: string,
  lineStart: number,
): { readonly key?: string; readonly value?: string; readonly next: number } {
  const head = new RegExp(ASSIGNMENT_HEAD.source, "uy");
  head.lastIndex = lineStart;
  const key = head.exec(text)?.groups?.key;
  if (key === undefined) {
    return { next: nextLineOf(text, lineStart) };
  }
  const parts = new RegExp(WORD_PART.source, "uy");
  parts.lastIndex = head.lastIndex;
  let value = "";
  let match = parts.exec(text);
  let end = head.lastIndex;
  while (match?.groups !== undefined) {
    value += partTextOf(match.groups);
    end = parts.lastIndex;
    match = parts.exec(text);
  }
  const trailer = new RegExp(TRAILER.source, "uy");
  trailer.lastIndex = end;
  if (trailer.exec(text) === null) {
    return { next: nextLineOf(text, lineStart) };
  }
  return { key, value, next: trailer.lastIndex };
}

/** The variables a `CLAUDE_ENV_FILE` exports, a later assignment over an earlier one. */
function envFileExportsOf(text: string): Record<string, string> {
  const exports: Record<string, string> = {};
  let at = 0;
  while (at < text.length) {
    const read = assignmentAt(text, at);
    if (read.key !== undefined && read.value !== undefined) {
      exports[read.key] = read.value;
    }
    at = Math.max(read.next, at + 1);
  }
  return exports;
}

/** The denylist the translator runs under: `SEATD_ENV_DENYLIST` as the daemon reads it, else the default. */
function envDenylistOf(parent: ChildEnv): readonly string[] {
  const raw = parent[DENYLIST_SETTING];
  if (raw === undefined) {
    return DEFAULT_ENV_DENYLIST;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((entry: unknown) => typeof entry === "string")) {
      return parsed;
    }
  } catch (error: unknown) {
    // Not a JSON array: the default holds, as nothing looser may.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return DEFAULT_ENV_DENYLIST;
}

function isDenied(key: string, denylist: readonly string[]): boolean {
  return denylist.some((pattern) => {
    if (pattern.endsWith(PREFIX_MARK)) {
      return key.startsWith(pattern.slice(0, -PREFIX_MARK.length));
    }
    return key === pattern;
  });
}

/** `added` without the translator's credentials (its own selector's target and the parent's) or the denylist's. */
function credentialFreeEnvOf(added: ChildEnv, parent: ChildEnv): Record<string, string> {
  const parentTarget = parent[HOST_AUTH_SELECTOR];
  const denylist = envDenylistOf(parent);
  return Object.fromEntries(
    Object.entries(stripChildCredentials(added)).filter(
      ([key]) => key !== parentTarget && !isDenied(key, denylist),
    ),
  );
}

/** What a `CLAUDE_ENV_FILE` hands on: its exports, filtered as `credentialFreeEnvOf`, less the bridge's own keys. */
function hookExportsOf(text: string, parent: ChildEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(credentialFreeEnvOf(envFileExportsOf(text), parent)).filter(
      ([key]) => !BRIDGE_HOOK_KEYS.has(key),
    ),
  );
}

/** A child's environment: the parent's and then `added`, each stripped of the translator's credentials first. */
function childEnvWith(parent: ChildEnv, added: ChildEnv): Record<string, string> {
  return { ...stripChildCredentials(parent), ...credentialFreeEnvOf(added, parent) };
}

export type { ChildEnv };
export { childEnvWith, credentialFreeEnvOf, envFileExportsOf, hookExportsOf };
