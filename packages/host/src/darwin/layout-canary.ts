import { kinfoMib, kinfoRefusal } from "./kinfo-proc.ts";
import { procPidInfo, sysctlMib, type Timebase } from "./libsystem.ts";
import { factOf, layoutRefusal, PROC_PIDTASKALLINFO, taskAllInfoOf } from "./proc-info.ts";

/*
 * The layout canary of macOS's process reads (.dev/plans/macos-support, milestones 09 and 13): before an adapter
 * answers anything, both reads must name its pid and parent and agree on its kernel start to the microsecond.
 * Runtime uptime starts after exec or translation, not when the kernel creates the process, so it cannot check
 * that timestamp. Apple calls both structures subject to change.
 */

/** What the canary reads into: room for a `proc_taskallinfo` and for a `kinfo_proc`. */
interface CanaryBuffers {
  readonly task: Uint8Array;
  readonly kinfo: Uint8Array;
}

/** Why this process's own `kinfo_proc` does not name its pid, its parent and the start its task read gives, if so. */
function ownIdentityRefusal(buffers: CanaryBuffers, timebase: Timebase): string | undefined {
  const fact = factOf(taskAllInfoOf(buffers.task), timebase);
  if (fact.kind !== "known") {
    return "this process's own proc_taskallinfo names no start";
  }
  const read = sysctlMib(kinfoMib(process.pid), buffers.kinfo);
  if (!read.ok) {
    return `sysctl KERN_PROC_PID of this process failed with errno ${read.error}`;
  }
  return kinfoRefusal(
    { bytes: buffers.kinfo, length: read.value },
    { pid: process.pid, parent: process.ppid, start: fact.value.start },
  );
}

/** Why this process's own reads do not hold the layout the offsets assume, or undefined when they do. */
function ownRefusal(buffers: CanaryBuffers, timebase: Timebase): string | undefined {
  if (timebase.denom === 0) {
    return "the Mach clock's ratio reads zero";
  }
  const read = procPidInfo({ pid: process.pid, flavor: PROC_PIDTASKALLINFO }, buffers.task);
  if (!read.ok) {
    return `proc_pidinfo of this process failed with errno ${read.error}`;
  }
  const refusal = layoutRefusal(
    { bytes: buffers.task, length: read.value },
    { pid: process.pid, parent: process.ppid },
  );
  if (refusal !== undefined) {
    return refusal;
  }
  return ownIdentityRefusal(buffers, timebase);
}

/** Throws, naming the field that moved, unless this process's own reads hold the layout the offsets assume. */
export function checkLayout(buffers: CanaryBuffers, timebase: Timebase): void {
  const refusal = ownRefusal(buffers, timebase);
  if (refusal !== undefined) {
    throw new Error(`seatd cannot read processes on this macOS: ${refusal}`);
  }
}
