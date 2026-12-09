/*
 * The user's systemd, as `seatd upgrade` asks it: whether a unit is running, which program it runs, and a restart.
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

type Env = Readonly<Record<string, string | undefined>>;

/** A unit as the manager answered: running, not running in the state it named, or the manager could not be asked. */
type UnitState =
  | { readonly kind: "active" }
  | { readonly kind: "inactive"; readonly state: string }
  | { readonly kind: "unreachable"; readonly reason: string };

/** One systemctl run's output and how it ended. */
async function systemctl(
  program: string,
  input: { readonly words: readonly string[]; readonly env: Env },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([program, "--user", ...input.words], {
    env: { ...input.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: SYSTEMCTL_TIMEOUT_MS,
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
  readonly env: Env;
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
  input: { readonly unit: string; readonly env: Env },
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
  input: { readonly unit: string; readonly env: Env },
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

/** Restarts `unit`; undefined when it restarted, else what systemctl said. */
async function restartUnit(
  program: string,
  input: { readonly unit: string; readonly env: Env },
): Promise<string | undefined> {
  const run = await systemctl(program, { words: ["restart", input.unit], env: input.env });
  if (run.exitCode === 0) {
    return undefined;
  }
  return saidOf(run);
}

export type { UnitState };
export { restartUnit, SYSTEMD_BOOTED, systemctlFolders, systemctlIn, unitProgram, unitState };
