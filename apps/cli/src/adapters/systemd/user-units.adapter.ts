import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import { environmentFiles, ROOTS } from "./root-environment.adapter.ts";

/*
 * The user's systemd, as `seatd upgrade` asks it: whether a unit is running, which program it runs, the environment
 * it gives that program, and a restart.
 * `systemctl` is looked for on the PATH and then where distributions put it, so a host that keeps it elsewhere (NixOS)
 * still finds it; a test gives a folder holding a stand-in. No unit file is ever read or written here: they carry the
 * person's own drop-ins.
 */

/** Where distributions put systemctl, looked in after the PATH. */
const SYSTEMCTL_FOLDERS: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];
/** What exists only on a host systemd booted, as sd_booted(3) asks. */
const SYSTEMD_BOOTED = "/run/systemd/system";
/** How long one systemctl call may take; a restart waits for the unit to start, which systemd bounds itself. */
const SYSTEMCTL_TIMEOUT_MS = 120_000;
/**
 * How long doctor waits for the user manager to say whether a unit is installed: a manager that answers does so at
 * once, and one that does not leaves doctor unable to tell, so it prints the start commands as before.
 */
const UNIT_LOOKUP_TIMEOUT_MS = 3000;
/** `systemctl is-active` prints one of these when it could ask the manager; anything else means it could not. */
const UNIT_STATES: ReadonlySet<string> = new Set([
  "active",
  "reloading",
  "inactive",
  "failed",
  "activating",
  "deactivating",
  "maintenance",
  "refreshing",
]);
/** The program an ExecStart runs, as `systemctl show` prints it: `{ path=/…/seatd-daemon ; argv[]=… }`. */
const EXEC_PATH = /(?:^|[{;]\s*)path=(?<path>[^ ;]+)/u;

/** One assignment of `systemctl show --property=Environment`: bare, or in double quotes when it holds a space. */
const ASSIGNMENT = /"(?<quoted>(?:[^"\\]|\\.)*)"|(?<bare>[^\s"]+)/gu;
/** A backslash escape inside a quoted assignment. */
const ESCAPED = /\\(?<character>.)/gu;

/** A unit as the manager answered: running, not running in the state it named, or the manager could not be asked. */
type UnitState =
  | { readonly kind: "active" }
  | { readonly kind: "inactive"; readonly state: string }
  | { readonly kind: "unreachable"; readonly reason: string };

/** One systemctl run's output and how it ended. */
async function systemctl(
  program: string,
  input: { readonly words: readonly string[]; readonly env: Environment; readonly timeoutMs?: number },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([program, "--user", ...input.words], {
    env: { ...input.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: input.timeoutMs ?? SYSTEMCTL_TIMEOUT_MS,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** What a failed systemctl said, or how it exited when it said nothing. */
function saidOf(run: { readonly exitCode: number; readonly stderr: string }): string {
  if (run.stderr !== "") {
    return run.stderr;
  }
  return `systemctl exited ${run.exitCode}`;
}

/** The folders systemctl is looked for in: those named, else the PATH's and then where distributions put it. */
function systemctlFolders(input: {
  readonly named?: readonly string[] | undefined;
  readonly env: Environment;
}): readonly string[] {
  if (input.named !== undefined) {
    return input.named;
  }
  const path = (input.env.PATH ?? "").split(":").filter((folder) => folder.startsWith("/"));
  return [...path, ...SYSTEMCTL_FOLDERS];
}

/** The systemctl to ask in `folders`, or undefined where there is none. */
function systemctlIn(folders: readonly string[]): string | undefined {
  // The option is spelled PATH, which the naming rule reads as a property name.
  return Bun.which("systemctl", Object.fromEntries([["PATH", folders.join(":")]])) ?? undefined;
}

/**
 * Whether `unit` runs. Only a state the manager named counts as an answer: a manager that cannot be reached (no
 * XDG_RUNTIME_DIR under sudo or ssh) prints none, and is "could not ask", never "not running".
 */
async function unitState(
  program: string,
  input: { readonly unit: string; readonly env: Environment },
): Promise<UnitState> {
  const run = await systemctl(program, { words: ["is-active", input.unit], env: input.env });
  const state = run.stdout.split("\n")[0] ?? "";
  if (!UNIT_STATES.has(state)) {
    return { kind: "unreachable", reason: saidOf(run) };
  }
  if (run.exitCode === 0 && state === "active") {
    return { kind: "active" };
  }
  return { kind: "inactive", state };
}

/** The program `unit` starts, as its ExecStart names it, or undefined when that cannot be read. */
async function unitProgram(
  program: string,
  input: { readonly unit: string; readonly env: Environment },
): Promise<string | undefined> {
  const run = await systemctl(program, {
    words: ["show", input.unit, "--property=ExecStart", "--value"],
    env: input.env,
  });
  if (run.exitCode !== 0) {
    return undefined;
  }
  return EXEC_PATH.exec(run.stdout)?.groups?.path;
}

/** Keep each source separate: the newest database at any named root decides, not just the last assignment. */
async function unitEnvironments(
  program: string,
  input: { readonly unit: string; readonly env: Environment },
): Promise<readonly Result<Environment, string>[]> {
  const { env, unit } = input;
  const [run, userEnvironment, list, unset] = await Promise.all([
    systemctl(program, { words: ["show", unit, "--property=Environment", "--value"], env }),
    systemctl(program, { words: ["show", "--property=Environment", "--value"], env }),
    systemctl(program, { words: ["show", unit, "--property=EnvironmentFiles", "--value"], env }),
    systemctl(program, { words: ["show", unit, "--property=UnsetEnvironment", "--value"], env }),
  ]);
  const unknown = err("the user manager could not report the daemon environment");
  const sources: Result<Environment, string>[] = [];
  for (const property of [userEnvironment, run]) {
    if (property.exitCode === 0) {
      sources.push(ok(assignments(property.stdout)));
    } else {
      sources.push(unknown);
    }
  }
  if (list.exitCode === 0) {
    sources.push(...(await environmentFiles(list.stdout)));
  } else {
    sources.push(unknown);
  }
  if (unset.exitCode === 0) {
    const known = sources.filter((source) => source.ok).map((source) => source.value);
    sources.push(ok(removals(known, unset.stdout)));
  } else {
    sources.push(unknown);
  }
  return sources;
}

/** UnsetEnvironment is applied last, by name or by an exact NAME=value match. */
function removals(sources: readonly Environment[], text: string): Environment {
  const unset = new Set(wordsOf(text));
  const removed: Record<string, undefined> = {};
  for (const name of ROOTS) {
    const source = sources.findLast((entry) => entry[name] !== undefined);
    if (unset.has(name) || (source !== undefined && unset.has(`${name}=${source[name]}`))) {
      removed[name] = undefined;
    }
  }
  return removed;
}

function wordsOf(text: string): readonly string[] {
  return Array.from(
    text.matchAll(ASSIGNMENT),
    (match) => match.groups?.bare ?? match.groups?.quoted?.replaceAll(ESCAPED, "$<character>") ?? "",
  );
}

/** The manager exposes the same Environment property as a unit, without show-environment's shell quoting. */
function assignments(text: string): Environment {
  const variables: Record<string, string> = {};
  for (const assignment of wordsOf(text)) {
    const equals = assignment.indexOf("=");
    const name = assignment.slice(0, equals);
    if (equals > 0 && ROOTS.has(name)) {
      variables[name] = assignment.slice(equals + 1);
    }
  }
  return variables;
}

/** Restarts `unit`; undefined when it restarted, else what systemctl said. */
async function restartUnit(
  program: string,
  input: { readonly unit: string; readonly env: Environment },
): Promise<string | undefined> {
  const run = await systemctl(program, { words: ["restart", input.unit], env: input.env });
  if (run.exitCode === 0) {
    return undefined;
  }
  return saidOf(run);
}

/**
 * Whether the user manager knows a unit file for `unit`, as `seatd doctor` asks before it names the unit in a command:
 * false only when the manager answered `not-found`, undefined when it could not be asked.
 */
async function isUnitInstalled(
  program: string,
  input: { readonly unit: string; readonly env: Environment },
): Promise<boolean | undefined> {
  const run = await systemctl(program, {
    words: ["show", input.unit, "--property=LoadState", "--value"],
    env: input.env,
    timeoutMs: UNIT_LOOKUP_TIMEOUT_MS,
  });
  // A lookup that ran out of time was killed, which is an exit that is not 0.
  if (run.exitCode !== 0 || run.stdout === "") {
    return undefined;
  }
  return run.stdout !== "not-found";
}

export type { UnitState };
export {
  isUnitInstalled,
  restartUnit,
  SYSTEMD_BOOTED,
  systemctlFolders,
  systemctlIn,
  unitEnvironments,
  unitProgram,
  unitState,
};
