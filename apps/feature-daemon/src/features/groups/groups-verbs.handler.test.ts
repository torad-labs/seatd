import { describe, expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { CapCeiling, CapCeilings, CapName } from "#kernel/seat-caps.ts";
import { parseSeatGroup, SEAT_GROUP_MAX_LENGTH, type SeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createGroupContainmentMemory, type GroupContainmentMemory } from "./group-containment.memory.ts";
import { createGroupsService } from "./groups.service.ts";
import { groupsVerbs } from "./groups-verbs.handler.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * `groupSet` and `groupStatus` as a caller sees them (28-seat-groups.md): a group's caps set on its containment and
 * read back, each in its own unit and null where the group holds none; its use and its seats, each named by the seat this
 * daemon runs in the scope; and every refusal with the code and reason the caller is answered.
 */

const KIBIBYTE = 1024;
const GIBIBYTE: number = KIBIBYTE * KIBIBYTE * KIBIBYTE;
const MEMORY_HIGH_GIBIBYTES = 8;
const MEMORY_MAX_GIBIBYTES = 12;
const QUOTA_PERCENT = 400;
const IO_WEIGHT = 40;
const TASKS = 4096;
const MEMORY_CEILING_GIBIBYTES = 16;
const CPU_WEIGHT_CEILING = 50;
const HOST = { kind: "host" } as const;
const NO_CAPS = {
  memoryHigh: null,
  memoryMax: null,
  cpuQuota: null,
  tasksMax: null,
  cpuWeight: null,
  ioWeight: null,
};

function unbounded(): CapCeilings {
  const none = (name: CapName): CapCeiling => ({ amount: undefined, setting: `CEILING_OF_${name}` });
  return {
    memoryHigh: none("memoryHigh"),
    memoryMax: none("memoryMax"),
    cpuQuota: none("cpuQuota"),
    tasksMax: none("tasksMax"),
    cpuWeight: none("cpuWeight"),
    ioWeight: none("ioWeight"),
  };
}

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`test group ${raw} is refused`);
  }
  return group.value;
}

function seatNamed(raw: string): SeatName {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`test seat ${raw} is refused`);
  }
  return seat.value;
}

interface World {
  readonly groups: GroupContainmentMemory;
  set(group: string, caps: JsonObject): Promise<VerbReply>;
  status(group: string): Promise<VerbReply>;
}

function world(
  options: {
    readonly ceilings?: Partial<CapCeilings>;
    readonly seatsByScope?: Readonly<Record<string, string>>;
  } = {},
): World {
  const containment = createGroupContainmentMemory();
  const seatsByScope = new Map(
    Object.entries(options.seatsByScope ?? {}).map(([scope, seat]) => [scope, seatNamed(seat)]),
  );
  const groups = createGroupsService({
    containment,
    ceilings: { ...unbounded(), ...options.ceilings },
    seats: { seatOfScope: (scope: string): SeatName | undefined => seatsByScope.get(scope) },
  });
  const verbs = groupsVerbs({ groups });
  return {
    groups: containment,
    set: (group: string, caps: JsonObject): Promise<VerbReply> =>
      verbs.groupSet.run({ connectionLost: KEPT_CONNECTION, principal: HOST, args: { group, caps } }),
    status: (group: string): Promise<VerbReply> =>
      verbs.groupStatus.run({ connectionLost: KEPT_CONNECTION, principal: HOST, args: { group } }),
  };
}

describe("groupSet", () => {
  test("a patch updates caps in their own units, preserves omitted values and removes only explicit none", async () => {
    const { set, status } = world();
    expect(
      await set("space", {
        memoryHigh: `${MEMORY_HIGH_GIBIBYTES}G`,
        cpuQuota: `${QUOTA_PERCENT}%`,
        ioWeight: IO_WEIGHT,
      }),
    ).toEqual({
      kind: "reply",
      result: {
        group: "space",
        slice: "seatd-group-space",
        caps: {
          ...NO_CAPS,
          memoryHigh: MEMORY_HIGH_GIBIBYTES * GIBIBYTE,
          cpuQuota: QUOTA_PERCENT,
          ioWeight: IO_WEIGHT,
        },
      },
    });
    const extended = await set("space", {
      memoryMax: `${MEMORY_MAX_GIBIBYTES}G`,
      tasksMax: TASKS,
      cpuWeight: CPU_WEIGHT_CEILING,
    });
    expect(extended).toMatchObject({
      result: {
        caps: {
          memoryHigh: MEMORY_HIGH_GIBIBYTES * GIBIBYTE,
          memoryMax: MEMORY_MAX_GIBIBYTES * GIBIBYTE,
          cpuQuota: QUOTA_PERCENT,
          ioWeight: IO_WEIGHT,
          tasksMax: TASKS,
          cpuWeight: CPU_WEIGHT_CEILING,
        },
      },
    });
    const remaining = await set("space", {
      memoryMax: "none",
      cpuWeight: "none",
      memoryHigh: "none",
      ioWeight: "none",
      cpuQuota: "none",
    });
    expect(await status("space")).toMatchObject({ result: { caps: { ...NO_CAPS, tasksMax: TASKS } } });
    expect(remaining).toMatchObject({ result: { caps: { ...NO_CAPS, tasksMax: TASKS } } });
    expect(await set("space", {})).toEqual(remaining);
  });
});

describe("groupSet refusals", () => {
  test("a cap above the daemon's ceiling is refused naming the setting that raises it, and no cap asked is set", async () => {
    const { set, status } = world({
      ceilings: {
        memoryHigh: {
          amount: MEMORY_CEILING_GIBIBYTES * GIBIBYTE,
          setting: "SEATD_GROUP_MEMORY_HIGH_CEILING",
        },
        cpuWeight: { amount: CPU_WEIGHT_CEILING, setting: "SEATD_GROUP_CPU_WEIGHT_CEILING" },
      },
    });
    expect(await set("space", { tasksMax: 10, memoryHigh: "32G" })).toEqual({
      kind: "refused",
      failure: {
        code: "BACKEND_DENIED",
        reason: "memoryHigh 32G is above this daemon's ceiling of 16G (SEATD_GROUP_MEMORY_HIGH_CEILING)",
      },
    });
    // Removing a weight puts it back at the default of 100, which is above a ceiling of 50.
    expect(await set("space", { cpuWeight: "none" })).toMatchObject({
      kind: "refused",
      failure: { code: "BACKEND_DENIED" },
    });
    expect(await status("space")).toMatchObject({ result: { caps: NO_CAPS } });
  });

  test("a cap that is not a value, or not a cap, is malformed and nothing is set", async () => {
    const { set, status } = world();
    for (const caps of [
      { memoryHigh: "lots" },
      { memoryMax: "50%" },
      { cpuQuota: "4" },
      { tasksMax: -1 },
      { cpuWeight: 0 },
      { ioWeight: 10_001 },
      { memory: "1G" },
      { tasksMax: 9, cpuWeight: 0 },
    ]) {
      expect(await set("space", caps)).toMatchObject({ kind: "refused", failure: { code: "MALFORMED" } });
    }
    expect(await status("space")).toMatchObject({ result: { caps: NO_CAPS } });
  });

  test("malformed names are rejected equally for setting and reading caps", async () => {
    const { set, status } = world();
    for (const name of [
      "Upper",
      "a--b",
      "-a",
      "a-",
      "a.b",
      "a b",
      "",
      "a".repeat(SEAT_GROUP_MAX_LENGTH + 1),
    ]) {
      const invalid = { kind: "refused", failure: { code: "MALFORMED" } };
      expect(await set(name, { tasksMax: 1 })).toMatchObject(invalid);
      expect(await status(name)).toMatchObject(invalid);
    }
  });
});

describe("host group refusals", () => {
  test("the backend's reason reaches both verbs and a failed write leaves no caps", async () => {
    const { set, groups, status } = world();
    groups.refuse("Failed to connect to bus");
    expect(await set("space", { tasksMax: 1 })).toEqual({
      kind: "refused",
      failure: { code: "BACKEND_DENIED", reason: "Failed to connect to bus" },
    });
    groups.refuse("memory.current cannot be read");
    expect(await status("space")).toEqual({
      kind: "refused",
      failure: { code: "BACKEND_DENIED", reason: "memory.current cannot be read" },
    });
    groups.refuse(undefined);
    expect(await status("space")).toMatchObject({ result: { caps: NO_CAPS } });
  });
});

describe("groupStatus", () => {
  test("a never-used group is inactive; the last seat leaving keeps it active, empty and capped", async () => {
    const { set, status, groups } = world();
    await set("idle", { memoryHigh: "1G" });
    expect(await status("idle")).toEqual({
      kind: "reply",
      result: {
        group: "idle",
        slice: "seatd-group-idle",
        isActive: false,
        memoryBytes: 0,
        cpuUsec: 0,
        cpuUserUsec: 0,
        cpuSystemUsec: 0,
        tasks: 0,
        caps: { ...NO_CAPS, memoryHigh: GIBIBYTE },
        seats: [],
      },
    });
    groups.place("seatd-spawn-leaving-0000000d.scope", groupNamed("idle"));
    groups.end("seatd-spawn-leaving-0000000d.scope");
    expect(await status("idle")).toMatchObject({
      result: { isActive: true, seats: [], caps: { ...NO_CAPS, memoryHigh: GIBIBYTE } },
    });
  });

  test("answers each scope in the group and the groups nested in it, with the seat this daemon runs in it", async () => {
    const { groups, status } = world({ seatsByScope: { "seatd-spawn-eli-0000000a.scope": "eli" } });
    groups.place("seatd-spawn-eli-0000000a.scope", groupNamed("space-programs"));
    groups.place("seatd-spawn-other-0000000b.scope", groupNamed("space"));
    groups.place("seatd-spawn-elsewhere-0000000c.scope", groupNamed("spaces"));
    expect(await status("space")).toMatchObject({
      result: {
        isActive: true,
        seats: [
          { seat: "eli", group: "space-programs", scope: "seatd-spawn-eli-0000000a.scope" },
          { group: "space", scope: "seatd-spawn-other-0000000b.scope" },
        ],
      },
    });
    expect(await status("space-programs")).toMatchObject({
      result: { seats: [{ seat: "eli", group: "space-programs", scope: "seatd-spawn-eli-0000000a.scope" }] },
    });
  });
});
