import type { JsonObject } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { requireNumber } from "./result-field-readers.ts";

/**
 * What a seat's containment or a group's uses now: the figures `groupStatus` answers for a group and `seatUsage` for
 * a seat's own scope (28-seat-groups.md). Both replies carry them under these names, so one reader reads both. On
 * Linux they are the kernel's own counters for the cgroup.
 */

/** The numbers every reply of a resource use carries, in their order. */
const USE_KEYS = ["memoryBytes", "cpuUsec", "cpuUserUsec", "cpuSystemUsec", "tasks"] as const;

interface ResourceUse {
  /** Memory in use, in bytes. */
  readonly memoryBytes: number;
  /** CPU time used, in microseconds, and its user and system parts. */
  readonly cpuUsec: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
  /** Threads and processes together. */
  readonly tasks: number;
}

/** The figures from a reply, each a number, or the first one missing named as malformed. */
function readResourceUse(reply: JsonObject): ParseResult<ResourceUse> {
  const use: Partial<Record<(typeof USE_KEYS)[number], number>> = {};
  for (const key of USE_KEYS) {
    const figure = requireNumber(reply, key);
    if (!figure.ok) {
      return figure;
    }
    use[key] = figure.value;
  }
  return ok({
    memoryBytes: use.memoryBytes ?? 0,
    cpuUsec: use.cpuUsec ?? 0,
    cpuUserUsec: use.cpuUserUsec ?? 0,
    cpuSystemUsec: use.cpuSystemUsec ?? 0,
    tasks: use.tasks ?? 0,
  });
}

export type { ResourceUse };
export { readResourceUse };
