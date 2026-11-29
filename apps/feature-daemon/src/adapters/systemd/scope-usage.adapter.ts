import { scopeCgroupPathOf } from "@seatd/host/linux/cgroup-path";
import type { ScopeLeader, ScopeUsage, ScopeUse } from "#features/usage/scope-usage.port.ts";
import { ok, type Result } from "#kernel/result.ts";
import { cgroupCount, cgroupLimit, cgroupText, cpuTimeOf } from "./cgroup-files.adapter.ts";

/*
 * What a seat's own scope uses, read from its cgroup folder as a group's slice is (28-seat-groups.md). The folder is
 * found from the leader's `/proc/<pid>/cgroup`, which must name the scope the seat was started in, so a pid reused
 * by a process outside it reads as a reason, never as another process's figures. No systemd call is made, so one
 * call reads fifty seats in file reads alone.
 *
 * A seat's leader is the `systemd-run` that starts its scope, and it is in its parent's cgroup until systemd has
 * started the scope and moved it in, which takes a moment longer than the spawn's reply when many seats start at
 * once. A leader outside its scope is read again until it is in it, for a bounded wait, and only then is that the
 * reason. A leader that is gone is the reason at once.
 */

const PROC_ROOT = "/proc";
const CGROUP_ROOT = "/sys/fs/cgroup";
const ENTRY_WAIT_MS = 3000;
const ENTRY_POLL_MS = 50;

/** Where the reads are made, and how long a leader is waited for to enter its scope. Tests set each. */
interface CgroupScopeUsageDeps {
  readonly procRoot?: string;
  readonly cgroupRoot?: string;
  readonly entryWaitMs?: number;
}

/** The leader's scope's cgroup path now, or why it has none: `isGone` when the leader's record cannot be read. */
async function scopePathNow(
  procRoot: string,
  leader: ScopeLeader,
): Promise<{ readonly path: Result<string, string>; readonly isGone: boolean }> {
  const records = await cgroupText(`${procRoot}/${leader.pid}`, "cgroup");
  if (!records.ok) {
    return { path: records, isGone: true };
  }
  return { path: scopeCgroupPathOf(records.value, leader.scope), isGone: false };
}

/** The leader's scope's cgroup path, read again while the leader is outside its scope, until `deadline`. */
async function enteredScopePath(
  procRoot: string,
  leader: ScopeLeader,
  deadline: number,
): Promise<Result<string, string>> {
  const read = await scopePathNow(procRoot, leader);
  if (read.path.ok || read.isGone || Date.now() >= deadline) {
    return read.path;
  }
  await Bun.sleep(ENTRY_POLL_MS);
  return enteredScopePath(procRoot, leader, deadline);
}

async function readScopeFolder(folder: string): Promise<Result<ScopeUse, string>> {
  const [memory, cpu, tasks, memoryHigh, memoryMax] = await Promise.all([
    cgroupCount(folder, "memory.current"),
    cpuTimeOf(folder),
    cgroupCount(folder, "pids.current"),
    cgroupLimit(folder, "memory.high"),
    cgroupLimit(folder, "memory.max"),
  ]);
  if (!memory.ok) {
    return memory;
  }
  if (!cpu.ok) {
    return cpu;
  }
  if (!tasks.ok) {
    return tasks;
  }
  if (!memoryHigh.ok) {
    return memoryHigh;
  }
  if (!memoryMax.ok) {
    return memoryMax;
  }
  return ok({
    memoryBytes: memory.value,
    ...cpu.value,
    tasks: tasks.value,
    memoryHigh: memoryHigh.value,
    memoryMax: memoryMax.value,
  });
}

function createCgroupScopeUsage(deps: CgroupScopeUsageDeps = {}): ScopeUsage {
  const procRoot = deps.procRoot ?? PROC_ROOT;
  const cgroupRoot = deps.cgroupRoot ?? CGROUP_ROOT;
  const entryWaitMs = deps.entryWaitMs ?? ENTRY_WAIT_MS;
  return {
    read: async (leader: ScopeLeader): Promise<Result<ScopeUse, string>> => {
      const path = await enteredScopePath(procRoot, leader, Date.now() + entryWaitMs);
      if (!path.ok) {
        return path;
      }
      return readScopeFolder(`${cgroupRoot}${path.value}`);
    },
  };
}

export type { CgroupScopeUsageDeps };
export { createCgroupScopeUsage };
