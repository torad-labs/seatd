import type { CapAmounts } from "#kernel/seat-caps.ts";

/**
 * A seat's own caps as its scope's properties take them (28-seat-groups.md): memory in bytes written as a size, a
 * quota as a percent, and the rest as numbers. A cap the spawn did not ask for is absent, so the daemon's holds.
 */
interface ScopeCaps {
  readonly memoryHigh?: string;
  readonly memoryMax?: string;
  readonly cpuQuota?: string;
  readonly tasksMax?: number;
  readonly cpuWeight?: number;
  readonly ioWeight?: number;
}

/** The caps a spawn asked of its seat's scope, written as the scope's properties take them. */
function scopeCapsOf(asked: CapAmounts | undefined): ScopeCaps {
  const caps: { -readonly [Key in keyof ScopeCaps]: ScopeCaps[Key] } = {};
  if (asked?.memoryHigh !== undefined) {
    caps.memoryHigh = String(asked.memoryHigh);
  }
  if (asked?.memoryMax !== undefined) {
    caps.memoryMax = String(asked.memoryMax);
  }
  if (asked?.cpuQuota !== undefined) {
    caps.cpuQuota = `${asked.cpuQuota}%`;
  }
  if (asked?.tasksMax !== undefined) {
    caps.tasksMax = asked.tasksMax;
  }
  if (asked?.cpuWeight !== undefined) {
    caps.cpuWeight = asked.cpuWeight;
  }
  if (asked?.ioWeight !== undefined) {
    caps.ioWeight = asked.ioWeight;
  }
  return caps;
}

export type { ScopeCaps };
export { scopeCapsOf };
