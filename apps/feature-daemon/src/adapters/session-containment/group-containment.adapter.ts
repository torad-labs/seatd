import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { type Placements, sweep, userPlacements } from "@seatd/host/session-membership";
import type {
  GroupContainment,
  GroupedScope,
  GroupReading,
  HeldCaps,
} from "#features/groups/group-containment.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatCaps } from "#kernel/seat-caps.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { type OwnProcesses, sparedOf } from "./own-processes.ts";
import { NOTHING, type SummedUse, summedUseOf } from "./summed-use.ts";

/*
 * GroupContainment for session containment (.dev/plans/macos-support, milestone 10): a group is the variable its seats'
 * launches set beside their scope's, so it can be read, by one pass over the user's processes, and never capped.
 */

/** Why a group's caps are refused here, which `seat group set` answers with. */
const NO_GROUP_CAPS =
  "this host cannot hold a cap for a group: it keeps no grouping of a seat's processes, so a group is read, not capped";
const NO_CAPS: HeldCaps = {
  memoryHigh: undefined,
  memoryMax: undefined,
  cpuQuota: undefined,
  tasksMax: undefined,
  cpuWeight: undefined,
  ioWeight: undefined,
};
/** A group's sweep of each of its scopes: more processes than one seat holds. */
const SWEEP_PROCESSES = 4096;

interface SessionGroupsDeps {
  readonly facts: ProcessFacts;
  /** The daemon and its terminal holder, which are in no group even where they carry a seat's. */
  readonly ownProcesses: OwnProcesses;
}

function isInGroup(placed: SeatGroup, group: SeatGroup): boolean {
  return placed === group || placed.startsWith(`${group}-`);
}

/** Every scope the pass found carrying `group` or a group nested in it, once each. */
function scopesIn(placements: Placements, group: SeatGroup): readonly GroupedScope[] {
  const scopes = new Map<string, SeatGroup>();
  for (const placement of placements.values()) {
    const placed = parseSeatGroup(placement.group ?? "");
    if (placement.scope !== undefined && placed.ok && isInGroup(placed.value, group)) {
      scopes.set(placement.scope, placed.value);
    }
  }
  return [...scopes].map(([scope, inGroup]) => ({ scope, group: inGroup }));
}

function add(left: SummedUse, right: SummedUse): SummedUse {
  return {
    memoryBytes: left.memoryBytes + right.memoryBytes,
    cpuUsec: left.cpuUsec + right.cpuUsec,
    cpuUserUsec: left.cpuUserUsec + right.cpuUserUsec,
    cpuSystemUsec: left.cpuSystemUsec + right.cpuSystemUsec,
    tasks: left.tasks + right.tasks,
  };
}

function readGroup(deps: SessionGroupsDeps, group: SeatGroup): Result<GroupReading, string> {
  const host = { facts: deps.facts, spared: sparedOf(deps) };
  const placements = userPlacements(host);
  if (placements.kind !== "known") {
    return err(`the user's processes could not be read: ${JSON.stringify(placements)}`);
  }
  const scopes = scopesIn(placements.value, group);
  let use = NOTHING;
  for (const { scope } of scopes) {
    const budget = { processes: SWEEP_PROCESSES };
    const pids = sweep(host, { id: scope, placements: placements.value, budget });
    if (pids.kind === "known") {
      use = add(use, summedUseOf(deps.facts, pids.value));
    }
  }
  return ok({ isActive: scopes.length > 0, ...use, caps: NO_CAPS, scopes });
}

/** Groups by their variable: read by one pass over the user's processes, never capped. */
function createSessionGroups(deps: SessionGroupsDeps): GroupContainment {
  return {
    nameOf: (group: SeatGroup): string => `seatd-group-${group}`,
    setCaps: (_group: SeatGroup, _caps: SeatCaps): Promise<Result<void, string>> =>
      Promise.resolve(err(NO_GROUP_CAPS)),
    read: (group: SeatGroup): Promise<Result<GroupReading, string>> =>
      Promise.resolve(readGroup(deps, group)),
  };
}

export type { SessionGroupsDeps };
export { createSessionGroups };
