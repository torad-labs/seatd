import { err, ok, type Result } from "./protocol-result.ts";
import {
  DEFAULT_ENV_DENYLIST,
  PROFILE_INTERPRETER_DENYLIST,
  SEATD_AUTHORITY_PREFIXES,
  SEATD_NAMESPACES,
  SEATD_VARIABLE,
  SEATD_WITHHELD_PREFIXES,
} from "./seatd-variables.ts";
import {
  describeVariableConflict,
  type Environment,
  readVariable,
  type VariableNames,
} from "./variable-names.ts";

/*
 * seatd's environment contract, the one every process applies (CLAUDE.md, "PTY server contract"): which variables
 * carry a seat's identity, which keys are seatd's authority that no caller hands a seat, and the configurable
 * denylist of loader variables. The daemon's spawn, the pipe launcher, its translators and the CLI's ssh path ask
 * these functions, so they cannot disagree about a key. Pure: an environment is handed in, never read.
 */

/** A `prefix*` denylist pattern ends in this; any other pattern names one exact key. */
const PREFIX_MARK = "*";
/** A shell variable name, the only key an isolated guest's launch may carry. */
const SHELL_NAME = /^[A-Za-z_][A-Za-z_0-9]*$/u;
/**
 * The keys an isolated guest's control sets or keeps from it: its home, paths and terminal, its session buses and
 * agents, seatd's whole namespace and the loader's, which a caller never names.
 */
const ISOLATION_RESERVED =
  /^(?:(?:HOME|PWD|OLDPWD|PATH|TMPDIR|TEMP|TMP|TERM|COLORTERM|LANG|PTY_SCOPE_ID|__proto__)$|(?:XDG|DBUS|SSH|GPG|SEATD|TORAD|OPENSHELL|LD|DYLD|BASH_FUNC)_)/u;

function namesOf(variable: VariableNames): readonly string[] {
  return [variable.current, ...variable.former];
}

/** A seat's identity under every name: what the daemon alone sets on a seat. */
const SEAT_IDENTITY_KEYS: ReadonlySet<string> = new Set(
  [SEATD_VARIABLE.seat, SEATD_VARIABLE.seatToken, SEATD_VARIABLE.seatModel].flatMap(namesOf),
);

/**
 * The attach token under every name: `seatd attach` still reads its former name, which no prefix covers. The role and
 * daemon tokens the CLI refuses to act beside are authority only where a prefix covers them: `TORAD_ROLE_TOKEN` is not,
 * as a program in a seat may read that name and declarations stored with it keep it.
 */
const ATTACH_TOKEN_KEYS: ReadonlySet<string> = new Set(namesOf(SEATD_VARIABLE.attachToken));

/** Whether a key is a seat's identity, under either name, which only the daemon sets. */
function isSeatIdentityKey(key: string): boolean {
  return SEAT_IDENTITY_KEYS.has(key);
}

/**
 * Whether a key is seatd's own authority, which no caller hands a seat: the identity only the daemon sets, the attach
 * token, and seatd's settings, root and tokens under any of their names. No operator setting
 * changes this: the configurable denylist is applied beside it, never in its place.
 */
function isSeatdAuthorityKey(key: string): boolean {
  return (
    SEAT_IDENTITY_KEYS.has(key) ||
    ATTACH_TOKEN_KEYS.has(key) ||
    SEATD_AUTHORITY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/**
 * Whether a key is seatd's own variable that a program a client starts never inherits from that client: its authority,
 * and any key of the former seat and attach families, the attach client's settings among them (`SEATD_ATTACH_*` is
 * authority already). The pipe launcher withholds these from the program it runs in a seat, except the seat's identity
 * and, for a managed launch that may come back, its scope. The CLI's ssh path withholds them from the remote side and
 * from tmux's panes.
 */
function isSeatdOwnKey(key: string): boolean {
  return isSeatdAuthorityKey(key) || SEATD_WITHHELD_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Whether a key is in seatd's namespace at all, under its current or its former prefix. */
function isInSeatdNamespace(key: string): boolean {
  return SEATD_NAMESPACES.some((prefix) => key.startsWith(prefix));
}

/** Whether a caller may name `key` in an isolated guest's environment: a shell name none of its control reserves. */
function isIsolatedEnvKey(key: string): boolean {
  return SHELL_NAME.test(key) && !ISOLATION_RESERVED.test(key);
}

/** `env` without seatd's own variables (`isSeatdOwnKey`), and without a key whose value is absent. */
function withoutSeatdOwn(env: Environment): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !isSeatdOwnKey(entry[0]),
    ),
  );
}

/**
 * The seat a process's environment says it runs in, or undefined outside one: the seatd name when it is set, else the
 * former name. Set means present, an empty value included, as a seat's environment is read to tell whether there is
 * one.
 */
function seatOf(env: Environment): string | undefined {
  return namesOf(SEATD_VARIABLE.seat)
    .map((name) => env[name])
    .find((value) => value !== undefined);
}

/** Whether `key` is one `pattern` refuses: a `prefix*` pattern every key it starts, another that one key. */
function matchesDenylistPattern(key: string, pattern: string): boolean {
  if (pattern.endsWith(PREFIX_MARK)) {
    return key.startsWith(pattern.slice(0, -PREFIX_MARK.length));
  }
  return key === pattern;
}

/** Whether any pattern of `denylist` refuses `key`. */
function isDenied(key: string, denylist: readonly string[]): boolean {
  return denylist.some((pattern) => matchesDenylistPattern(key, pattern));
}

/** The keys a `prefix*` pattern's prefix starts, or undefined for a pattern that names one exact key. */
function prefixOf(pattern: string): string | undefined {
  if (pattern.endsWith(PREFIX_MARK)) {
    return pattern.slice(0, -PREFIX_MARK.length);
  }
  return undefined;
}

/**
 * Whether `denylist` refuses every key `pattern` refuses. An exact key is covered by any entry matching it; a
 * `prefix*` pattern only by an entry whose prefix starts its own, as `*` or `L*` covers `LD_*`. Exact names never
 * cover a prefix, however many of its keys they list: `LD_PRELOAD` leaves `LD_LIBRARY_PATH` admitted.
 */
function isDenylistPatternCovered(pattern: string, denylist: readonly string[]): boolean {
  const prefix = prefixOf(pattern);
  if (prefix === undefined) {
    return isDenied(pattern, denylist);
  }
  return denylist.some((entry) => {
    const entryPrefix = prefixOf(entry);
    return entryPrefix !== undefined && prefix.startsWith(entryPrefix);
  });
}

/** A single-name setting's present, trimmed value; blank is unset. A conflict needs two names, so there is none. */
function settingValueOf(env: Environment, variable: VariableNames): Result<string | undefined, string> {
  const read = readVariable(env, variable);
  if (!read.ok) {
    return err(describeVariableConflict(read.error));
  }
  return ok(read.value?.value);
}

/** `SEATD_EXEC_POLICY`: `any`, the default, runs any program; `profiles` only those a profile declares. */
function execPolicyOf(env: Environment): Result<"any" | "profiles", string> {
  const read = settingValueOf(env, SEATD_VARIABLE.execPolicy);
  if (!read.ok) {
    return read;
  }
  const value = read.value ?? "any";
  if (value !== "any" && value !== "profiles") {
    return err(`${SEATD_VARIABLE.execPolicy.current} must be any or profiles`);
  }
  return ok(value);
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string");
}

/** `raw` as a JSON list of patterns, or undefined when it is not one. */
function patternListOf(raw: string): readonly string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isStringList(parsed)) {
      return parsed;
    }
    return undefined;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The operator's `SEATD_ENV_DENYLIST`, a JSON list of names and `prefix*` patterns, or undefined when it is unset. A
 * value that is no JSON list of strings is refused with the reason, and each process decides what a refusal means.
 */
function configuredEnvDenylistOf(env: Environment): Result<readonly string[] | undefined, string> {
  const read = settingValueOf(env, SEATD_VARIABLE.envDenylist);
  if (!read.ok) {
    return read;
  }
  if (read.value === undefined) {
    return ok(undefined);
  }
  const patterns = patternListOf(read.value);
  if (patterns === undefined) {
    return err(
      `${SEATD_VARIABLE.envDenylist.current} must be a JSON array of variable names or prefix* patterns`,
    );
  }
  return ok(patterns);
}

/**
 * The denylist a seat's environment passes, as `SEATD_ENV_DENYLIST` and `SEATD_EXEC_POLICY` set it: the operator's
 * list (`configuredEnvDenylistOf`), which replaces the default; else the loader variables, and under `profiles` the
 * interpreter preload variables too. A refused list, or an unknown policy when the list is unset, is refused with the
 * reason.
 */
function envDenylistOf(env: Environment): Result<readonly string[], string> {
  const configured = configuredEnvDenylistOf(env);
  if (!configured.ok) {
    return configured;
  }
  if (configured.value !== undefined) {
    return ok(configured.value);
  }
  const policy = execPolicyOf(env);
  if (!policy.ok) {
    return policy;
  }
  if (policy.value === "profiles") {
    return ok([...DEFAULT_ENV_DENYLIST, ...PROFILE_INTERPRETER_DENYLIST]);
  }
  return ok(DEFAULT_ENV_DENYLIST);
}

export {
  configuredEnvDenylistOf,
  envDenylistOf,
  execPolicyOf,
  isDenied,
  isDenylistPatternCovered,
  isInSeatdNamespace,
  isIsolatedEnvKey,
  isSeatdAuthorityKey,
  isSeatdOwnKey,
  isSeatIdentityKey,
  seatOf,
  withoutSeatdOwn,
};
