import type { HeldCaps } from "#features/groups/group-containment.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { CAP_NAMES, type CapAmount, type CapName, type SeatCaps } from "#kernel/seat-caps.ts";
import { parseTimespanUsec } from "./systemd-timespan.ts";

/*
 * A group slice's caps as systemd's properties (28-seat-groups.md): the assignments `systemctl set-property` is given,
 * and the `systemctl show` lines its caps and state are read back from.
 */

/** A quota of one percent of one CPU is ten milliseconds of CPU time each second. */
const USEC_PER_PERCENT = 10_000;
const INFINITY = "infinity";
const U64_BITS = 64n;
/** What `systemctl show` writes for a weight no one set: `[not set]` on newer systemd, the largest u64 on older. */
const UNSET_WEIGHTS: ReadonlySet<string> = new Set(["[not set]", "", String(2n ** U64_BITS - 1n)]);
const WHOLE_NUMBER = /^\d+$/u;
const LINE_BREAK = /\r?\n/u;

/** Each cap's systemd property, and what systemd is told to remove it. */
const PROPERTIES: { readonly [Name in CapName]: { readonly property: string; readonly removed: string } } = {
  memoryHigh: { property: "MemoryHigh", removed: INFINITY },
  memoryMax: { property: "MemoryMax", removed: INFINITY },
  cpuQuota: { property: "CPUQuota", removed: "" },
  tasksMax: { property: "TasksMax", removed: INFINITY },
  cpuWeight: { property: "CPUWeight", removed: "" },
  ioWeight: { property: "IOWeight", removed: "" },
};

/** What a slice's state is read from, as `systemctl show -p` names each. */
const PROPERTIES_SHOWN: readonly string[] = [
  "ControlGroup",
  "ActiveState",
  "MemoryHigh",
  "MemoryMax",
  "CPUQuotaPerSecUSec",
  "TasksMax",
  "CPUWeight",
  "IOWeight",
];

/** A slice as `systemctl show` answers for it, running or not. */
interface ShownSlice {
  readonly caps: HeldCaps;
  /** Its cgroup's path below the cgroup root, when it runs. */
  readonly controlGroup: string | undefined;
}

/** One cap as systemd writes the property: an amount in systemd's unit, or the value that removes it. */
function assignmentOf(name: CapName, amount: CapAmount): string {
  const { property, removed } = PROPERTIES[name];
  if (amount === "none") {
    return `${property}=${removed}`;
  }
  if (name === "cpuQuota") {
    return `${property}=${amount}%`;
  }
  return `${property}=${amount}`;
}

/** The `Property=value` assignments that set the caps asked, in the order the caps are named; none for none asked. */
function capAssignments(caps: SeatCaps): readonly string[] {
  return CAP_NAMES.flatMap((name) => {
    const amount = caps[name];
    if (amount === undefined) {
      return [];
    }
    return [assignmentOf(name, amount)];
  });
}

/** `Key=Value` lines as systemd prints them, keyed by property. */
function propertiesIn(shown: string): ReadonlyMap<string, string> {
  const read = new Map<string, string>();
  for (const line of shown.split(LINE_BREAK)) {
    const at = line.indexOf("=");
    if (at > 0) {
      read.set(line.slice(0, at), line.slice(at + 1));
    }
  }
  return read;
}

/** A limit systemd shows as a whole number, or `infinity` for none. */
function limitOf(property: string, shown: string): Result<number | undefined, string> {
  if (shown === INFINITY) {
    return ok(undefined);
  }
  if (!WHOLE_NUMBER.test(shown)) {
    return err(`systemd shows ${property} as '${shown}', which is not a limit`);
  }
  return ok(Number(shown));
}

function weightOf(property: string, shown: string): Result<number | undefined, string> {
  if (UNSET_WEIGHTS.has(shown)) {
    return ok(undefined);
  }
  if (!WHOLE_NUMBER.test(shown)) {
    return err(`systemd shows ${property} as '${shown}', which is not a weight`);
  }
  return ok(Number(shown));
}

function quotaOf(shown: string): Result<number | undefined, string> {
  if (shown === INFINITY) {
    return ok(undefined);
  }
  const usec = parseTimespanUsec(shown);
  if (!usec.ok) {
    return err(`systemd shows CPUQuotaPerSecUSec as ${usec.error}`);
  }
  return ok(usec.value / USEC_PER_PERCENT);
}

function heldCapsOf(shown: ReadonlyMap<string, string>): Result<HeldCaps, string> {
  const shownAs = (property: string): string => shown.get(property) ?? "";
  const reads: { readonly [Name in CapName]: Result<number | undefined, string> } = {
    memoryHigh: limitOf("MemoryHigh", shownAs("MemoryHigh")),
    memoryMax: limitOf("MemoryMax", shownAs("MemoryMax")),
    cpuQuota: quotaOf(shownAs("CPUQuotaPerSecUSec")),
    tasksMax: limitOf("TasksMax", shownAs("TasksMax")),
    cpuWeight: weightOf("CPUWeight", shownAs("CPUWeight")),
    ioWeight: weightOf("IOWeight", shownAs("IOWeight")),
  };
  const refused = CAP_NAMES.map((name) => reads[name]).find((read) => !read.ok);
  if (refused !== undefined && !refused.ok) {
    return refused;
  }
  const amountOf = (name: CapName): number | undefined => {
    const read = reads[name];
    if (!read.ok) {
      return undefined;
    }
    return read.value;
  };
  return ok({
    memoryHigh: amountOf("memoryHigh"),
    memoryMax: amountOf("memoryMax"),
    cpuQuota: amountOf("cpuQuota"),
    tasksMax: amountOf("tasksMax"),
    cpuWeight: amountOf("cpuWeight"),
    ioWeight: amountOf("ioWeight"),
  });
}

/** A slice's caps and, when it runs, its cgroup, from what `systemctl show` printed for `PROPERTIES_SHOWN`. */
function parseShownSlice(shown: string): Result<ShownSlice, string> {
  const properties = propertiesIn(shown);
  const caps = heldCapsOf(properties);
  if (!caps.ok) {
    return caps;
  }
  const controlGroup = properties.get("ControlGroup") ?? "";
  if (properties.get("ActiveState") !== "active" || controlGroup === "") {
    return ok({ caps: caps.value, controlGroup: undefined });
  }
  return ok({ caps: caps.value, controlGroup });
}

export type { ShownSlice };
export { capAssignments, PROPERTIES_SHOWN, parseShownSlice };
