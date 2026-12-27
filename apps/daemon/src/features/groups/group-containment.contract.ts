import { describe, expect, test } from "bun:test";
import type { Result } from "#kernel/result.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { GroupContainment, GroupReading } from "./group-containment.port.ts";

/*
 * What every GroupContainment promises (.dev/plans/macos-support, milestone 04), stated once and run against each
 * implementation: the memory one everywhere, Linux's where a user manager can start real scopes. A world
 * starts a seat's scope in a group with a program running in it, without the suite knowing how.
 */

/** 256 MiB and a weight of 50: the caps the suite sets on a group, which no program of it comes near. */
const MEMORY_CAP = 268_435_456;
const CPU_WEIGHT = 50;

interface GroupWorld {
  readonly groups: GroupContainment;
  /** Whether this host can cap a group (`ContainmentCapabilities.hasGroupCaps`). */
  readonly hasGroupCaps: boolean;
  /** A group no other test of the run names, and, given one, a group nested in it. */
  group(outer?: SeatGroup): SeatGroup;
  /** Starts a seat's scope in the group, with a program of one task running in it, and answers the scope's id. */
  place(group: SeatGroup): Promise<string>;
  end(): Promise<void>;
}

async function inWorld(
  makeWorld: () => GroupWorld,
  body: (world: GroupWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function readingOf(read: Result<GroupReading, string>): GroupReading {
  if (!read.ok) {
    throw new Error(`the group could not be read: ${read.error}`);
  }
  return read.value;
}

function capTests(makeWorld: () => GroupWorld): void {
  test("where groups can be capped, a cap set is read back and none removes it; elsewhere a set is refused", () =>
    inWorld(makeWorld, async (world: GroupWorld) => {
      const group = world.group();
      const set = await world.groups.setCaps(group, { memoryMax: MEMORY_CAP, cpuWeight: CPU_WEIGHT });
      // A host that cannot cap a group refuses with a reason, and the rest of the case is for one that can.
      expect(set.ok).toBe(world.hasGroupCaps);
      expect(set.ok || set.error.length > 0).toBe(true);
      if (!world.hasGroupCaps) {
        return;
      }
      const held = readingOf(await world.groups.read(group)).caps;
      expect([held.memoryMax, held.cpuWeight]).toEqual([MEMORY_CAP, CPU_WEIGHT]);
      expect((await world.groups.setCaps(group, { memoryMax: "none", cpuWeight: "none" })).ok).toBe(true);
      const removed = readingOf(await world.groups.read(group)).caps;
      expect([removed.memoryMax, removed.cpuWeight]).toEqual([undefined, undefined]);
    }));
}

function readTests(makeWorld: () => GroupWorld): void {
  test("a group keeps its identity as it starts and accounts for nested scopes but not siblings", () =>
    inWorld(makeWorld, async (world: GroupWorld) => {
      const outer = world.group();
      const inner = world.group(outer);
      const sibling = world.group();
      const name = world.groups.nameOf(outer);
      expect(name).not.toBe(world.groups.nameOf(sibling));
      expect(name).not.toBe(world.groups.nameOf(inner));
      const unused = { isActive: false, memoryBytes: 0, tasks: 0, scopes: [] };
      expect(readingOf(await world.groups.read(outer))).toMatchObject(unused);
      const outerScope = await world.place(outer);
      const innerScope = await world.place(inner);
      const reading = readingOf(await world.groups.read(outer));
      expect(reading.isActive).toBe(true);
      expect([...reading.scopes].sort((left, right) => left.scope.localeCompare(right.scope))).toEqual(
        [
          { scope: outerScope, group: outer },
          { scope: innerScope, group: inner },
        ].sort((left, right) => left.scope.localeCompare(right.scope)),
      );
      expect(reading.tasks).toBeGreaterThanOrEqual(2);
      expect(world.groups.nameOf(outer)).toBe(name);
      expect(readingOf(await world.groups.read(inner)).scopes).toEqual([{ scope: innerScope, group: inner }]);
      expect(readingOf(await world.groups.read(sibling))).toMatchObject(unused);
    }));
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
function groupContainmentContract(name: string, makeWorld: () => GroupWorld): void {
  describe(`GroupContainment: ${name}`, () => {
    capTests(makeWorld);
    readTests(makeWorld);
  });
}

export type { GroupWorld };
export { groupContainmentContract };
