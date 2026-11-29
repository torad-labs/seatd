/**
 * The names a seat learns its identity by, each under seatd's name and the old one, both set alike
 * (19-contracts.md sections 6 and 7): tools inside a seat may still read the old `TORAD_SEAT`, and read
 * `SEATD_SEAT` first once they know it.
 */
const SEAT_IDENTITY_NAMES = {
  seat: ["SEATD_SEAT", "TORAD_SEAT"],
  token: ["SEATD_SEAT_TOKEN", "TORAD_SEAT_TOKEN"],
  model: ["SEATD_SEAT_MODEL", "TORAD_SEAT_MODEL"],
} as const;

/** Keys only the daemon sets (`server/Dispatch.kt:333`), under both their names. */
const DAEMON_CONTROLLED_ENV_KEYS: ReadonlySet<string> = new Set([
  ...SEAT_IDENTITY_NAMES.seat,
  ...SEAT_IDENTITY_NAMES.token,
  ...SEAT_IDENTITY_NAMES.model,
]);

/**
 * seatd's own authority and configuration, under its names and the former ones it still reads (18-names.md section
 * 1): its settings, root and tokens are `SEATD_*`, and were `TORAD_SEATD_*`, `TORAD_SEAT_MEMORY_*` and `TORAD_FLEET_*`.
 * `TORAD_SEAT` itself is no prefix here, so `TORAD_SEAT_TOKEN` and the rest stay the daemon's to set.
 */
const SEATD_AUTHORITY_ENV_PREFIXES: readonly string[] = [
  "SEATD_",
  "TORAD_FLEET_",
  "TORAD_SEATD_",
  "TORAD_SEAT_MEMORY_",
];

/** The former name of `SEATD_ATTACH_TOKEN`, which `seatd attach` still reads; the other `TORAD_ATTACH_*` are not tokens. */
const SEATD_AUTHORITY_ENV_KEYS: ReadonlySet<string> = new Set(["TORAD_ATTACH_TOKEN"]);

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
 * Whether a key is authority no caller hands a seat: the seat identity only the daemon sets, seatd's own settings,
 * root and tokens under any of their names, and a harness session's own identity and credentials. No operator setting
 * changes this list: the configurable denylist is applied beside it, never in its place. The spawn drops these keys
 * from every seat's environment, and a declaration never stores them, so no row keeps the authority of whoever
 * declared it.
 */
export function isSeatdAuthorityKey(key: string): boolean {
  return (
    DAEMON_CONTROLLED_ENV_KEYS.has(key) ||
    SEATD_AUTHORITY_ENV_KEYS.has(key) ||
    HARNESS_SESSION_ENV_KEYS.has(key) ||
    SEATD_AUTHORITY_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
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
    Object.entries(env).filter(([key]) => key.length > 0 && !key.includes("=") && !isSeatdAuthorityKey(key)),
  );
}

/** Whether a key is one the daemon sets on a seat, its identity under both names, which a pipe seat's caller takes. */
export function isSeatIdentityKey(key: string): boolean {
  return DAEMON_CONTROLLED_ENV_KEYS.has(key);
}

export { SEAT_IDENTITY_NAMES };
