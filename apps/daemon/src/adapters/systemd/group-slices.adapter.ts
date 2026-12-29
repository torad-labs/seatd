import type { GroupContainment, GroupReading } from "#features/groups/group-containment.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatCaps } from "#kernel/seat-caps.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import { sliceOfGroup } from "./group-slice-name.ts";
import { controlFailureOf, runControlCommand } from "./run-control-command.ts";
import { DEFAULT_BINARY_DIRECTORIES, searchPathOf } from "./seat-scopes.adapter.ts";
import { readSliceUse } from "./slice-cgroup.adapter.ts";
import { capAssignments, PROPERTIES_SHOWN, parseShownSlice } from "./slice-properties.policy.ts";

/*
 * Groups' slices as the user's systemd and the kernel keep them. Caps are set with `systemctl
 * --user set-property --runtime`, so they last until the user's manager stops, at reboot, and a caller sets them again
 * after one. They are read back with `systemctl show`, which answers for a slice that is not running too, and what a
 * running slice uses is read from its cgroup's files. seatd never stops a slice: one stays running after its last
 * seat ends, with its caps, until its user's manager stops.
 */

const CGROUP_ROOT = "/sys/fs/cgroup";
const CONTROL_TIMEOUT_MS = 10_000;

interface SystemdGroupSlicesDeps {
  /** The environment `systemctl` runs with, which names the user's manager; absent, the daemon's own. */
  readonly controlEnv: Readonly<Record<string, string>> | undefined;
  /** Where `systemctl` is looked for. Tests point it at a stand-in. */
  readonly binaryDirectories?: readonly string[];
  /** Where the cgroup tree is mounted. Tests point it at a folder. */
  readonly cgroupRoot?: string;
}

/** Runs `systemctl` with these arguments and answers what it printed, or why it did not answer. */
type Systemctl = (args: readonly string[]) => Promise<Result<string, string>>;

function systemctlOf(deps: SystemdGroupSlicesDeps): Systemctl {
  const directories = deps.binaryDirectories ?? DEFAULT_BINARY_DIRECTORIES;
  return async (args: readonly string[]): Promise<Result<string, string>> => {
    const binary = Bun.which("systemctl", searchPathOf(directories));
    if (binary === null) {
      return err(
        `systemctl is not installed in ${directories.join(", ")}, so no group's slice can be reached`,
      );
    }
    const outcome = await runControlCommand({
      argv: [binary, ...args],
      env: deps.controlEnv,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    if (outcome.kind === "exited" && outcome.code === 0) {
      return ok(outcome.stdout);
    }
    return err(controlFailureOf(`systemctl ${args.join(" ")}`, outcome));
  };
}

async function setSliceCaps(
  systemctl: Systemctl,
  request: { readonly group: SeatGroup; readonly caps: SeatCaps },
): Promise<Result<void, string>> {
  const assignments = capAssignments(request.caps);
  if (assignments.length === 0) {
    return ok();
  }
  const set = await systemctl([
    "--user",
    "set-property",
    "--runtime",
    sliceOfGroup(request.group),
    ...assignments,
  ]);
  if (!set.ok) {
    return set;
  }
  return ok();
}

async function readSlice(
  systemctl: Systemctl,
  request: { readonly group: SeatGroup; readonly cgroupRoot: string },
): Promise<Result<GroupReading, string>> {
  const { group, cgroupRoot } = request;
  const properties = PROPERTIES_SHOWN.flatMap((property) => ["-p", property]);
  const shown = await systemctl(["--user", "show", sliceOfGroup(group), ...properties]);
  if (!shown.ok) {
    return shown;
  }
  const slice = parseShownSlice(shown.value);
  if (!slice.ok) {
    return slice;
  }
  const { caps, controlGroup } = slice.value;
  if (controlGroup === undefined) {
    return ok({
      isActive: false,
      memoryBytes: 0,
      cpuUsec: 0,
      cpuUserUsec: 0,
      cpuSystemUsec: 0,
      tasks: 0,
      caps,
      scopes: [],
    });
  }
  const use = await readSliceUse(`${cgroupRoot}${controlGroup}`, group);
  if (!use.ok) {
    return use;
  }
  return ok({ isActive: true, ...use.value, caps });
}

function createSystemdGroupSlices(deps: SystemdGroupSlicesDeps): GroupContainment {
  const systemctl = systemctlOf(deps);
  const cgroupRoot = deps.cgroupRoot ?? CGROUP_ROOT;
  return {
    nameOf: sliceOfGroup,
    setCaps: (group: SeatGroup, caps: SeatCaps): Promise<Result<void, string>> =>
      setSliceCaps(systemctl, { group, caps }),
    read: (group: SeatGroup): Promise<Result<GroupReading, string>> =>
      readSlice(systemctl, { group, cgroupRoot }),
  };
}

export { createSystemdGroupSlices };
