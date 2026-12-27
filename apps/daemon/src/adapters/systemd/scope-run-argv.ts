import type { ScopeLimits } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import { sliceOfGroup } from "./group-slice-name.ts";

/* The argv a seat's program starts under: `systemd-run --user --scope` with the scope's properties, then `choom`. */

/**
 * Default scope properties. Operators can tune the resource limits and stop window in settings:
 *  - SIGHUP, because an interactive shell ignores SIGTERM and a stopped seat would sit undead for
 *    systemd's default 90 s. TimeoutStopSec is the backstop for anything that ignores SIGHUP too.
 *  - A fork ceiling of 4096 tasks and a CPU quota of 8 cores, so one seat's runaway build cannot
 *    starve the other seats or the host.
 */
const SCOPE_KILL_SIGNAL = "SIGHUP";
const SCOPE_STOP_TIMEOUT_SECONDS = 8;
const SCOPE_TASKS_MAX = 4096;
const SCOPE_CPU_QUOTA = "800%";
/**
 * A scope has no Exec context, so systemd rejects OOMScoreAdjust= as an unknown property. `choom`
 * sets it on the leader and execs the provider in place, so the scoped leader pid is unchanged
 * (`pty/Lifecycle.kt:109-119`). It is a preference for which process the kernel kills first when
 * the whole host is out of memory. The caps are what contain a seat, so a host without `choom`
 * runs its seats in their scopes without it, and the daemon says so once at startup.
 */
const OOM_SCORE_ADJUST = 300;

/**
 * What places a scope in its group and weighs it: the group's slice, which systemd starts with every slice its name
 * nests in, and the CPU and IO weights the seat asks for. None of it when the seat has no group and asks no weight, so
 * such a seat runs in `app.slice` with systemd's default weights, as every seat ran before groups.
 */
function placementArguments(limits: ScopeLimits, group: SeatGroup | undefined): readonly string[] {
  const placed: string[] = [];
  if (group !== undefined) {
    placed.push(`--slice=${sliceOfGroup(group)}`);
  }
  if (limits.cpuWeight !== undefined) {
    placed.push("-p", `CPUWeight=${limits.cpuWeight}`);
  }
  if (limits.ioWeight !== undefined) {
    placed.push("-p", `IOWeight=${limits.ioWeight}`);
  }
  return placed;
}

/** The memory caps the scope holds, each one given; the daemon gives all three. */
function memoryArguments(limits: ScopeLimits): readonly string[] {
  const held: string[] = [];
  if (limits.memoryHigh !== undefined) {
    held.push("-p", `MemoryHigh=${limits.memoryHigh}`);
  }
  if (limits.memoryMax !== undefined) {
    held.push("-p", `MemoryMax=${limits.memoryMax}`);
  }
  if (limits.memorySwapMax !== undefined) {
    held.push("-p", `MemorySwapMax=${limits.memorySwapMax}`);
  }
  return held;
}

export function argvPrefixOf(options: {
  readonly systemdRun: string;
  /** Undefined when the host has no `choom`: the seat runs in its scope without the OOM score adjustment. */
  readonly choom: string | undefined;
  readonly unit: ScopeName;
  readonly limits: ScopeLimits;
  readonly group: SeatGroup | undefined;
}): readonly string[] {
  const { systemdRun, choom, unit, limits, group } = options;
  const scoped = [
    systemdRun,
    "--user",
    "--scope",
    "--expand-environment=no",
    // A failed scope is unloaded too, and ceilings a supervisor nests in a scope outlive a change to its properties.
    "--collect",
    "-p",
    "Delegate=yes",
    `--unit=${unit}`,
    "-p",
    `KillSignal=${SCOPE_KILL_SIGNAL}`,
    "-p",
    `TimeoutStopSec=${limits.stopTimeoutSeconds ?? SCOPE_STOP_TIMEOUT_SECONDS}`,
    ...memoryArguments(limits),
    "-p",
    `TasksMax=${limits.tasksMax ?? SCOPE_TASKS_MAX}`,
    "-p",
    `CPUQuota=${limits.cpuQuota ?? SCOPE_CPU_QUOTA}`,
    ...placementArguments(limits, group),
    "--",
  ];
  if (choom === undefined) {
    return scoped;
  }
  return [...scoped, choom, "-n", String(limits.oomScoreAdjust ?? OOM_SCORE_ADJUST), "--"];
}
