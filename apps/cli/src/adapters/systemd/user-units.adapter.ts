/*
 * The user's systemd, as `seatd upgrade` uses it: which of seatd's units are running, and a restart of each one that
 * is, so it runs the build just installed. `systemctl` is looked for only in the folders it is given, by default the
 * ones only root can write, as the daemon looks for systemd-run; a test gives a folder holding a stand-in. No unit file
 * is ever read or written here: they carry the person's own drop-ins.
 */

/** The folders only root can write, where systemctl is looked for unless others are named. */
const SYSTEMCTL_FOLDERS: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];

/** What became of one unit: restarted, left alone because it was not running, or a restart that failed and why. */
type UnitOutcome =
  | { readonly unit: string; readonly outcome: "restarted" }
  | { readonly unit: string; readonly outcome: "notActive" }
  | { readonly unit: string; readonly outcome: "failed"; readonly reason: string };

/** No systemctl to ask, as on macOS; or each unit's outcome, in the order given. */
type UnitsOutcome =
  | { readonly kind: "noSystemd" }
  | { readonly kind: "units"; readonly units: readonly UnitOutcome[] };

interface UnitsOptions {
  /** The environment systemctl runs with, which names the user's manager. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where systemctl is looked for. Default: the folders only root can write. */
  readonly systemctlFolders?: readonly string[] | undefined;
}

/** What one systemctl run printed on its standard error, and how it exited. */
async function systemctl(
  program: string,
  input: { readonly words: readonly string[]; readonly env: UnitsOptions["env"] },
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  const child = Bun.spawn([program, "--user", ...input.words], {
    env: { ...input.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { exitCode, stderr: stderr.trim() };
}

/** Restarts `unit` when systemd says it is active; else leaves it alone. */
async function restartIfActive(
  unit: string,
  input: { readonly program: string; readonly env: UnitsOptions["env"] },
): Promise<UnitOutcome> {
  const active = await systemctl(input.program, { words: ["is-active", "--quiet", unit], env: input.env });
  if (active.exitCode !== 0) {
    return { unit, outcome: "notActive" };
  }
  const restart = await systemctl(input.program, { words: ["restart", unit], env: input.env });
  if (restart.exitCode === 0) {
    return { unit, outcome: "restarted" };
  }
  let said = restart.stderr;
  if (said === "") {
    said = `systemctl exited ${restart.exitCode}`;
  }
  return { unit, outcome: "failed", reason: said };
}

/**
 * Restarts each of `units` that systemd says is active, in the order given, and leaves the rest alone. A unit that
 * is not active, or a manager that cannot be reached, is not running seatd under systemd, so it is not restarted:
 * the program picks the new build up at its next start.
 */
async function restartActiveUnits(units: readonly string[], options: UnitsOptions): Promise<UnitsOutcome> {
  const folders = options.systemctlFolders ?? SYSTEMCTL_FOLDERS;
  // The option is spelled PATH, which the naming rule reads as a property name.
  const program = Bun.which("systemctl", Object.fromEntries([["PATH", folders.join(":")]]));
  if (program === null) {
    return { kind: "noSystemd" };
  }
  // One at a time, in order: the daemon restarts before the programs that talk to it.
  const outcomes = await units.reduce<Promise<readonly UnitOutcome[]>>(
    async (before, unit) => [...(await before), await restartIfActive(unit, { program, env: options.env })],
    Promise.resolve([]),
  );
  return { kind: "units", units: outcomes };
}

export type { UnitOutcome, UnitsOutcome };
export { restartActiveUnits };
