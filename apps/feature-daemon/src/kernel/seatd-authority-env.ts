import { isSeatdAuthorityKey } from "@seatd/protocol/seatd-environment";

/**
 * The keys a harness session sets for itself, which a seat started from inside one must never inherit: its
 * identity (Claude Code's session id, pid, child-session marker, entrypoint, messaging socket and token), and
 * the model and effort it chose for itself. A seat that inherits the child-session marker saves no transcript
 * and writes no live process record, so status reads it as working for good (a lead seat, 2026-11-10); one
 * that inherits the model runs the caller's model in place of the spawn's.
 */
const HARNESS_SESSION_ENV_KEYS: ReadonlySet<string> = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_RESTART_WRAPPED",
  "CLAUDE_EFFORT",
  "ANTHROPIC_MODEL",
]);

/**
 * Whether a key is authority no caller hands a seat: seatd's own, as the environment contract names it (the seat
 * identity only the daemon sets, seatd's settings, root and tokens under any of their names), and a harness session's
 * own identity and credentials. No operator setting changes this list: the configurable denylist is applied beside it,
 * never in its place. The spawn drops these keys from every seat's environment, and a declaration never stores them,
 * so no row keeps the authority of whoever declared it.
 */
export function isSeatAuthorityKey(key: string): boolean {
  return isSeatdAuthorityKey(key) || HARNESS_SESSION_ENV_KEYS.has(key);
}

/**
 * The environment a stored declaration may hold: every variable but seatd's authority, and only keys that name one
 * variable. An entry's name ends at its first `=`, so a key `TORAD_ATTACH_TOKEN=x` is that token's entry, and an empty
 * key names none; the spawn drops both. The declaration store applies this to every row it writes, whatever path
 * wrote it, and to the rows an earlier daemon left when it opens them, so no row holds the authority of whoever
 * declared it. Undefined stays undefined: a row with no environment of its own starts from the daemon's.
 */
export function storableLaunchEnv(
  env: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (env === undefined) {
    return undefined;
  }
  // fromEntries defines own properties, so a caller's `__proto__` key stays a plain key.
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => key.length > 0 && !key.includes("=") && !isSeatAuthorityKey(key)),
  );
}
