import type { Read } from "@seatd/host/process-facts.port";
import type { ExactProcess, PidOnly } from "@seatd/host/process-signals.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { ESCAPE_MARKER, type EscapeEnv, trimmedBaseOf } from "./pipe-escape.policy.ts";

/*
 * The hand-off between the escape's two runs of the launcher (37-splice-bundled-seatd.md section 6.2): which
 * environment names cross, the text they cross as, where their folder sits, and what the run inside puts back.
 * The folder is made fresh for each launch by the adapter, owner-only with an unpredictable name, and holds three
 * files: the environment's, whose unlink is the one claim that decides which of the two runs launches, and the
 * ready file the run inside publishes with its own pid before it claims, which is how the outer launcher learns
 * where its stops belong; beside it, published first, the start of that run's life (`readyRunOf`), so that no later
 * process given the pid is taken for it.
 *
 * Which names cross: all of the launch's, in their given order, once each, minus the ones below. A name that is
 * not a shell identifier (such as `BASH_FUNC_x%%`) cannot be set in a service, and the names a service manager
 * sets for each unit it starts are left for the session's own manager to set, since carrying the caller's would
 * hand the new service another unit's identity, listen sockets and watchdog. The marker is set by the escape.
 */

const SHELL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HANDOFF_FILE = "env.json";
const READY_FILE = "ready";

/** An unlink that landed, found no ticket (ENOENT), or failed for any other reason. */
type HandoffClaim = "claimed" | "absent" | "failed";

/** The per-unit names a manager sets itself, which therefore stay behind. */
const MANAGER_NAMES = new Set([
  "_",
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "NOTIFY_SOCKET",
  "MANAGERPID",
  "MANAGERPIDFDID",
  "SYSTEMD_EXEC_PID",
  "MAINPID",
  ESCAPE_MARKER,
]);

/** The per-unit name families a manager sets itself: listen sockets, the watchdog, memory pressure, monitors. */
const MANAGER_PREFIXES = ["LISTEN_", "WATCHDOG_", "MEMORY_PRESSURE_", "MONITOR_"] as const;

/**
 * What reading the hand-off file found. `read` means the file was one this launch wrote; reading claims
 * nothing, the unlink after it does that. `refused` means a file was there but was not one this launch wrote.
 * `absent` means no claim stands to win: the file was never there, or the outer launcher's unlink landed first
 * and the launch is its.
 */
type HandoffRead =
  | { readonly kind: "read"; readonly text: string }
  | { readonly kind: "refused" }
  | { readonly kind: "absent" };

function isManagerName(name: string): boolean {
  if (MANAGER_NAMES.has(name)) {
    return true;
  }
  return MANAGER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** The names among `names` that cross into the service, as this file's head sets out. */
function forwardedEnvNamesOf(names: readonly string[]): readonly string[] {
  const forwarded: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (SHELL_IDENTIFIER.test(name) && !isManagerName(name) && !seen.has(name)) {
      seen.add(name);
      forwarded.push(name);
    }
  }
  return forwarded;
}

/**
 * Where this launch's hand-off folder is made: under the per-user runtime folder when the environment names one
 * (it is the user's own, mode 0700), else under the temp folder it names, else `/tmp` — on Linux, what the
 * operating system's temp folder comes to either way. The answer is the prefix the folder's unpredictable name
 * is built on, since the folder itself is made fresh, and never a name another launch or user can guess.
 */
function handoffDirPrefixOf(env: EscapeEnv): string {
  const runtime = trimmedBaseOf(env.XDG_RUNTIME_DIR ?? "");
  const tempDir = trimmedBaseOf(env.TMPDIR ?? "");
  let dir = "/tmp";
  if (runtime.length > 0) {
    dir = runtime;
  } else if (tempDir.length > 0) {
    dir = tempDir;
  }
  return `${dir}/seatd-pipe-escape-`;
}

/** The file in the hand-off folder that carries the forwarded environment. */
function handoffFileOf(dir: string): string {
  return `${dir}/${HANDOFF_FILE}`;
}

/** The file in the hand-off folder the run inside writes with its own pid, once it has taken the hand-off. */
function readyFileOf(dir: string): string {
  return `${dir}/${READY_FILE}`;
}

/** The hand-off file's text: the forwarded name and value pairs, as one JSON record. */
function handoffTextOf(env: EscapeEnv): string {
  const entries: [string, string][] = [];
  for (const name of forwardedEnvNamesOf(Object.keys(env))) {
    const value = env[name];
    if (value !== undefined) {
      entries.push([name, value]);
    }
  }
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * The pairs a hand-off file's text gives back, read by the run inside the service. A text that is not a record
 * of strings gives nothing, and neither does an unread file: the run then keeps the environment the manager
 * gave it, which is the worse outcome but never a failed launch. The marker itself is never a pair.
 */
function restoredEnvOf(text: string | undefined): Record<string, string> {
  if (text === undefined) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return {};
    }
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (name !== ESCAPE_MARKER && typeof value === "string") {
      entries.push([name, value]);
    }
  }
  return Object.fromEntries(entries);
}

/** The pid a ready file's text names, or undefined when it names none a stop could be sent to. */
function readyPidOf(text: string | undefined): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  return pid;
}

/**
 * The file beside the ready file at `readyPath` that holds the start of the life of the run with `pid`: named for the
 * pid, so a start is only ever read for the pid it was written with.
 */
function readyStartFileOf(readyPath: string, pid: number): string {
  return `${readyPath}.${pid}.start`;
}

/** What a reader of a ready file learns of the run it names. */
interface ReadyRead {
  readonly readyText: string | undefined;
  /** The text of the start file for `pid`, or undefined when there is none. */
  startTextOf(pid: number): string | undefined;
  /** The life that has the pid now, read when the run's own start was never written. */
  lifeOf(pid: number): Read<ExactProcess>;
}

/**
 * The run a ready file names: its pid, which the ready file holds as every build has written it, and the start of its
 * life, which a build that knows it publishes in a file of its own beside the ready file before the ready file, where
 * a build before it never looks. A ready file with no start file beside it is from a build that wrote none: the life
 * the pid names is read now, as that build's launcher took the pid then. A run whose start cannot be had is named by
 * its pid alone, which no stop is sent to and which is gone only once no process has the pid.
 */
function readyRunOf(read: ReadyRead): ExactProcess | PidOnly | undefined {
  const pid = readyPidOf(read.readyText);
  if (pid === undefined) {
    return undefined;
  }
  const startText = read.startTextOf(pid);
  if (startText !== undefined) {
    const start = parseProcessStart(startText.trim());
    if (start === undefined) {
      return { pid };
    }
    return { pid, start };
  }
  const life = read.lifeOf(pid);
  if (life.kind !== "known") {
    return { pid };
  }
  return life.value;
}

/**
 * The names among `present` the hand-off makes stale in the run inside: everything it does not carry that the
 * manager did not set for this unit. The run's environment is then the launch's own plus the manager's, never
 * what its runtime happened to load (an `.env` file first) before the hand-off was put back.
 */
function droppedEnvNamesOf(
  present: readonly string[],
  restored: Readonly<Record<string, string>>,
): readonly string[] {
  return present.filter((name) => !(isManagerName(name) || Object.hasOwn(restored, name)));
}

export type { HandoffClaim, HandoffRead, ReadyRead };
export {
  droppedEnvNamesOf,
  forwardedEnvNamesOf,
  handoffDirPrefixOf,
  handoffFileOf,
  handoffTextOf,
  readyFileOf,
  readyPidOf,
  readyRunOf,
  readyStartFileOf,
  restoredEnvOf,
};
