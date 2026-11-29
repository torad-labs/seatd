import { err, ok, type Result } from "#kernel/result.ts";
import { CAP_NAMES, type CapName, type SeatCaps } from "#kernel/seat-caps.ts";
import { groupLineage, type SeatGroup } from "#kernel/seat-group.ts";
import type { GroupContainment, GroupedScope, GroupReading, HeldCaps } from "./group-containment.port.ts";

/**
 * Groups kept in this process: caps set on a group stay whether or not it runs, a scope started in a group starts it
 * and every group its name nests in, and a group stays running after its last scope ends. A group's use is the sum of
 * what was laid for the scopes in it and in the groups nested in it, zero unless a test lays some.
 */
interface GroupContainmentMemory extends GroupContainment {
  /** Starts a seat scope in a group. */
  place(scope: string, group: SeatGroup): void;
  /** What a placed scope uses from now on, which its group's reading sums. */
  lay(scope: string, use: Partial<ScopeFigures>): void;
  /** Ends a scope. Its group keeps running. */
  end(scope: string): void;
  /** Has every later call refused with this reason, or answered again once it is undefined. */
  refuse(reason: string | undefined): void;
}

/** What one scope in a group uses. */
type ScopeFigures = Pick<GroupReading, "memoryBytes" | "cpuUsec" | "cpuUserUsec" | "cpuSystemUsec" | "tasks">;

const NO_USE: ScopeFigures = { memoryBytes: 0, cpuUsec: 0, cpuUserUsec: 0, cpuSystemUsec: 0, tasks: 0 };

function sumOf(figures: readonly ScopeFigures[]): ScopeFigures {
  return figures.reduce(
    (sum, use) => ({
      memoryBytes: sum.memoryBytes + use.memoryBytes,
      cpuUsec: sum.cpuUsec + use.cpuUsec,
      cpuUserUsec: sum.cpuUserUsec + use.cpuUserUsec,
      cpuSystemUsec: sum.cpuSystemUsec + use.cpuSystemUsec,
      tasks: sum.tasks + use.tasks,
    }),
    NO_USE,
  );
}

const NO_CAPS: HeldCaps = {
  memoryHigh: undefined,
  memoryMax: undefined,
  cpuQuota: undefined,
  tasksMax: undefined,
  cpuWeight: undefined,
  ioWeight: undefined,
};

function isInGroup(scopeGroup: SeatGroup, group: SeatGroup): boolean {
  return scopeGroup === group || scopeGroup.startsWith(`${group}-`);
}

function createGroupContainmentMemory(): GroupContainmentMemory {
  const caps = new Map<SeatGroup, HeldCaps>();
  const running = new Set<SeatGroup>();
  const scopes = new Map<string, { readonly group: SeatGroup; readonly use: ScopeFigures }>();
  let refusal: string | undefined;
  return {
    nameOf: (group: SeatGroup): string => `seatd-group-${group}`,
    setCaps: (group: SeatGroup, asked: SeatCaps): Promise<Result<void, string>> => {
      if (refusal !== undefined) {
        return Promise.resolve(err(refusal));
      }
      const held: Record<CapName, number | undefined> = { ...(caps.get(group) ?? NO_CAPS) };
      for (const name of CAP_NAMES) {
        const amount = asked[name];
        if (amount === "none") {
          held[name] = undefined;
        } else if (amount !== undefined) {
          held[name] = amount;
        }
      }
      caps.set(group, held);
      return Promise.resolve(ok());
    },
    read: (group: SeatGroup): Promise<Result<GroupReading, string>> => {
      if (refusal !== undefined) {
        return Promise.resolve(err(refusal));
      }
      const inGroup = [...scopes].filter(([, placed]) => isInGroup(placed.group, group));
      const held: GroupedScope[] = inGroup.map(([scope, placed]) => ({ scope, group: placed.group }));
      return Promise.resolve(
        ok({
          isActive: running.has(group),
          ...sumOf(inGroup.map(([, placed]) => placed.use)),
          caps: caps.get(group) ?? NO_CAPS,
          scopes: held,
        }),
      );
    },
    place: (scope: string, group: SeatGroup): void => {
      scopes.set(scope, { group, use: NO_USE });
      for (const outer of groupLineage(group)) {
        running.add(outer);
      }
    },
    lay: (scope: string, use: Partial<ScopeFigures>): void => {
      const placed = scopes.get(scope);
      if (placed !== undefined) {
        scopes.set(scope, { group: placed.group, use: { ...NO_USE, ...use } });
      }
    },
    end: (scope: string): void => {
      scopes.delete(scope);
    },
    refuse: (reason: string | undefined): void => {
      refusal = reason;
    },
  };
}

export type { GroupContainmentMemory };
export { createGroupContainmentMemory };
