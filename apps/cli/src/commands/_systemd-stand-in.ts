/*
 * The one fake in `seatd upgrade`'s tests: a stand-in `systemctl` that answers as a user manager would, saying which
 * units run, which program each starts and the environment it gives it, and writes down every call it took.
 */

/** The units the stand-in reports running: the daemon, gateway, coordinator and holder; the mirror is not. */
const RUNNING_UNITS: readonly string[] = [
  "seatd.service",
  "seatd-web.service",
  "seatd-workflows.service",
  "seatd-holder.service",
];

async function run(command: readonly string[]): Promise<void> {
  const child = Bun.spawn([...command], { stdout: "ignore", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) {
    throw new Error(`${command.join(" ")} exited ${code}: ${stderr}`);
  }
}

/** How the stand-in systemd behaves: a unit whose restart fails, a manager it cannot reach, the folder units run. */
interface SystemdShape {
  readonly failing?: string | undefined;
  readonly isUnreachable?: boolean | undefined;
  readonly isStarting?: boolean;
  /** The folder whose seatd-daemon the units' ExecStart names. */
  readonly runs: string;
  /** A shell command a restart of seatd.service runs first, as a new daemon migrating the database before it fails. */
  readonly onRestart?: string | undefined;
  /** What the units' Environment= shows, as `systemctl show` prints it; none unless given. */
  readonly environment?: string | undefined;
  readonly managerEnvironment?: string;
  readonly unsetEnvironment?: string;
  readonly environmentFiles?: string;
}

/** A `systemctl` that answers as a user manager would for `shape`, and writes down every call. */
async function systemdStandIn(
  home: string,
  shape: SystemdShape,
): Promise<{ readonly folder: string; readonly log: string }> {
  const folder = `${home}/systemd`;
  const log = `${home}/systemctl.log`;
  const lines = ["#!/bin/sh", `printf '%s\\n' "$*" >> '${log}'`];
  if (shape.isUnreachable === true) {
    lines.push("echo 'Failed to connect to bus: No medium found' >&2", "exit 1");
  }
  if (shape.isStarting === true) {
    lines.push('if [ "$2" = is-active ] && [ "$3" = seatd.service ]; then echo activating; exit 3; fi');
  }
  lines.push(
    "shift",
    'case "$1" in',
    `  is-active) for unit in ${RUNNING_UNITS.join(" ")}; do [ "$unit" = "$2" ] && { echo active; exit 0; }; done; echo inactive; exit 3 ;;`,

    `  show) [ "$2" = --property=Environment ] && { cat '${folder}/manager'; exit 0; }; case "$3" in`,
    `    --property=Environment) cat '${folder}/environment' ;;`,
    `    --property=UnsetEnvironment) cat '${folder}/unset' ;;`,
    `    --property=EnvironmentFiles) cat '${folder}/files' ;;`,
    `    *) echo "{ path=${shape.runs}/seatd-daemon ; argv[]=${shape.runs}/seatd-daemon ; ignore_errors=no }" ;;`,
    "    esac ;;",
    `  restart) [ "$2" = seatd.service ] && { ${shape.onRestart ?? "true"}; }; [ "$2" = '${shape.failing ?? ""}' ] && { echo "Job for $2 failed." >&2; exit 1; }; exit 0 ;;`,
    "  *) exit 1 ;;",
    "esac",
    "",
  );
  await Bun.write(`${folder}/systemctl`, lines.join("\n"));
  await run(["chmod", "755", `${folder}/systemctl`]);
  await Bun.write(`${folder}/manager`, shape.managerEnvironment ?? "");
  await Bun.write(`${folder}/environment`, shape.environment ?? "");
  await Bun.write(`${folder}/unset`, shape.unsetEnvironment ?? "");
  await Bun.write(`${folder}/files`, shape.environmentFiles ?? "");
  await Bun.write(log, "");
  return { folder, log };
}

/** Every call the stand-in systemctl took, in order. */
async function systemctlCalls(log: string): Promise<readonly string[]> {
  return (await Bun.file(log).text()).split("\n").filter((line) => line !== "");
}

export { systemctlCalls, systemdStandIn };
