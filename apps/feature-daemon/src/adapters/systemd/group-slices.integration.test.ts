import { afterAll, describe, expect, test } from "bun:test";
import type { GroupedScope, GroupReading } from "#features/groups/group-containment.port.ts";
import type { Result } from "#kernel/result.ts";
import type { CapName } from "#kernel/seat-caps.ts";
import { cgroupHolding, groupNamed, shownFor, slicesOver, standIn } from "./_group-slices-stand-in.ts";
import { ran } from "./_process-runs.ts";
import { createSystemdGroupSlices } from "./group-slices.adapter.ts";

/*
 * A group's slice as systemd and the kernel keep it (28-seat-groups.md): caps set with `systemctl set-property
 * --runtime`, and read back with `systemctl show` and the slice's cgroup files. Here a stand-in `systemctl` records
 * what it was asked and answers as systemd does, and a folder stands in for `/sys/fs/cgroup`, so every answer systemd
 * gives is read the way the real one is. The e2e test `seat-groups.e2e.test.ts` runs the same against the real ones.
 */

const KIBIBYTE = 1024;
const GIBIBYTE: number = KIBIBYTE * KIBIBYTE * KIBIBYTE;
const MEMORY_HIGH_GIBIBYTES = 8;
const MEMORY_MAX_GIBIBYTES = 12;
const U64_BITS = 64n;
const folder = `/tmp/seatd-group-slices-${crypto.randomUUID()}`;

/** Every cap set at once, each in its own unit, and the assignments systemd is given for them. */
const ALL_CAPS: Readonly<Record<CapName, number>> = {
  memoryHigh: MEMORY_HIGH_GIBIBYTES * GIBIBYTE,
  memoryMax: MEMORY_MAX_GIBIBYTES * GIBIBYTE,
  cpuQuota: 400,
  tasksMax: 4096,
  cpuWeight: 50,
  ioWeight: 40,
};
const ALL_ASSIGNMENTS: readonly string[] = [
  `MemoryHigh=${ALL_CAPS.memoryHigh}`,
  `MemoryMax=${ALL_CAPS.memoryMax}`,
  `CPUQuota=${ALL_CAPS.cpuQuota}%`,
  `TasksMax=${ALL_CAPS.tasksMax}`,
  `CPUWeight=${ALL_CAPS.cpuWeight}`,
  `IOWeight=${ALL_CAPS.ioWeight}`,
];
const SOME_CAP = { tasksMax: 10 };
const EVERY_CAP_REMOVED = {
  memoryHigh: "none",
  memoryMax: "none",
  cpuQuota: "none",
  tasksMax: "none",
  cpuWeight: "none",
  ioWeight: "none",
} as const;
/** What systemd is told to remove each cap: no limit for a limit, its default for a quota or a weight. */
const REMOVALS: readonly string[] = [
  "MemoryHigh=infinity",
  "MemoryMax=infinity",
  "CPUQuota=",
  "TasksMax=infinity",
  "CPUWeight=",
  "IOWeight=",
];

/** A running slice's files and the use they read as. */
const USE_FILES = {
  "memory.current": "1048576\n",
  "cpu.stat": "usage_usec 9000\nuser_usec 6000\nsystem_usec 3000\nnr_periods 0\n",
  "pids.current": "7\n",
};
const USE_READ = { memoryBytes: 1_048_576, cpuUsec: 9000, cpuUserUsec: 6000, cpuSystemUsec: 3000, tasks: 7 };
/** `1min 1.500000s` of CPU each second is 6150% of one CPU. */
const QUOTA_SHOWN = "1min 1.500000s";
const QUOTA_PERCENT = 6150;
const IO_WEIGHT = 40;
const OTHER_IO_WEIGHT = 20;
/** The largest u64, which older systemd shows for a weight no one set. */
const LARGEST_U64: string = String(2n ** U64_BITS - 1n);
const NOT_RUNNING: readonly (readonly [string, string])[] = [
  ["ControlGroup", ""],
  ["ActiveState", "inactive"],
];
const NO_USE = { isActive: false, memoryBytes: 0, cpuUsec: 0, cpuUserUsec: 0, cpuSystemUsec: 0, tasks: 0 };
const NO_CAPS = {
  memoryHigh: undefined,
  memoryMax: undefined,
  cpuQuota: undefined,
  tasksMax: undefined,
  cpuWeight: undefined,
  ioWeight: undefined,
};
const SHOW_ARGUMENTS: readonly string[] = [
  "--user",
  "show",
  "app-seatd-space.slice",
  ...[
    "ControlGroup",
    "ActiveState",
    "MemoryHigh",
    "MemoryMax",
    "CPUQuotaPerSecUSec",
    "TasksMax",
    "CPUWeight",
    "IOWeight",
  ].flatMap((property) => ["-p", property]),
];

/** The scopes a reading holds, by name, or none when it was refused. */
function sortedScopes(read: Result<GroupReading, string>): readonly GroupedScope[] {
  if (!read.ok) {
    return [];
  }
  return [...read.value.scopes].sort((left, right) => left.scope.localeCompare(right.scope));
}

afterAll(async () => {
  await ran(["rm", "-rf", "--", folder]);
});

describe("systemd group slices: setting caps", () => {
  test("sets each cap asked on the group's slice for this boot, in systemd's units", async () => {
    const stand = await standIn({ folder });
    expect(await slicesOver(stand).setCaps(groupNamed("space"), ALL_CAPS)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await stand.asked()).toEqual([
      ["--user", "set-property", "--runtime", "app-seatd-space.slice", ...ALL_ASSIGNMENTS],
    ]);
  });

  test("removes a cap set to none: no limit for a limit, systemd's default for a weight", async () => {
    const stand = await standIn({ folder });
    await slicesOver(stand).setCaps(groupNamed("space-programs"), EVERY_CAP_REMOVED);
    expect(await stand.asked()).toEqual([
      ["--user", "set-property", "--runtime", "app-seatd-space-programs.slice", ...REMOVALS],
    ]);
  });

  test("with no cap asked, asks systemd nothing", async () => {
    const stand = await standIn({ folder });
    expect(await slicesOver(stand).setCaps(groupNamed("space"), {})).toEqual({ ok: true, value: undefined });
    expect(await stand.asked()).toEqual([]);
  });

  test("a refusal from systemd is answered with what systemd said", async () => {
    const stand = await standIn({
      folder,
      exit: 1,
      stderr: "Failed to set unit properties: Access denied\n",
    });
    expect(await slicesOver(stand).setCaps(groupNamed("space"), SOME_CAP)).toEqual({
      ok: false,
      error: expect.stringContaining("Access denied"),
    });
  });

  test("without systemctl, nothing can be set, and the answer says where it was looked for", async () => {
    const slices = createSystemdGroupSlices({
      controlEnv: undefined,
      binaryDirectories: [`${folder}/nowhere`],
      cgroupRoot: `${folder}/nowhere`,
    });
    expect(await slices.setCaps(groupNamed("space"), SOME_CAP)).toEqual({
      ok: false,
      error: expect.stringContaining(`${folder}/nowhere`),
    });
  });
});

describe("systemd group slices: reading a running slice", () => {
  test("reads the caps systemd holds and the use the kernel counts, with every seat scope in the slice", async () => {
    const stand = await standIn({
      folder,
      shown: shownFor([
        ["MemoryHigh", String(ALL_CAPS.memoryHigh)],
        ["CPUQuotaPerSecUSec", QUOTA_SHOWN],
        ["TasksMax", String(ALL_CAPS.tasksMax)],
        ["IOWeight", String(IO_WEIGHT)],
      ]),
    });
    await cgroupHolding(stand, {
      files: USE_FILES,
      scopes: [
        "seatd-spawn-eli-0000000a.scope",
        "app-seatd-space-programs.slice/seatd-spawn-builder-0000000b.scope",
        "app-seatd-space-programs.slice/app-seatd-space-programs-deep.slice/seatd-spawn-0000000c.scope",
        "app-seatd-space-programs.slice/run-u12.scope",
      ],
    });
    const read = await slicesOver(stand).read(groupNamed("space"));
    expect(read).toEqual({
      ok: true,
      value: {
        isActive: true,
        ...USE_READ,
        caps: {
          ...NO_CAPS,
          memoryHigh: ALL_CAPS.memoryHigh,
          cpuQuota: QUOTA_PERCENT,
          tasksMax: ALL_CAPS.tasksMax,
          ioWeight: IO_WEIGHT,
        },
        scopes: expect.any(Array),
      },
    });
    expect<readonly { readonly scope: string; readonly group: string }[]>(sortedScopes(read)).toEqual([
      { scope: "seatd-spawn-0000000c.scope", group: "space-programs-deep" },
      { scope: "seatd-spawn-builder-0000000b.scope", group: "space-programs" },
      { scope: "seatd-spawn-eli-0000000a.scope", group: "space" },
    ]);
    expect(await stand.asked()).toEqual([SHOW_ARGUMENTS]);
  });

  test("a running slice whose cgroup file cannot be read is refused naming the file", async () => {
    const stand = await standIn({ folder, shown: shownFor([]) });
    await cgroupHolding(stand, {
      files: { "cpu.stat": "usage_usec 1\nuser_usec 1\nsystem_usec 0\n", "pids.current": "0\n" },
      scopes: [],
    });
    expect(await slicesOver(stand).read(groupNamed("space"))).toEqual({
      ok: false,
      error: expect.stringContaining("memory.current"),
    });
  });
});

describe("systemd group slices: reading a slice that is not running", () => {
  test("it uses nothing and holds no scope, and still answers its caps", async () => {
    const stand = await standIn({
      folder,
      shown: shownFor([...NOT_RUNNING, ["MemoryHigh", String(GIBIBYTE)]]),
    });
    expect(await slicesOver(stand).read(groupNamed("space"))).toEqual({
      ok: true,
      value: { ...NO_USE, caps: { ...NO_CAPS, memoryHigh: GIBIBYTE }, scopes: [] },
    });
  });

  test("a weight systemd writes as the largest number it holds is no weight set", async () => {
    const stand = await standIn({
      folder,
      shown: shownFor([...NOT_RUNNING, ["CPUWeight", LARGEST_U64], ["IOWeight", String(OTHER_IO_WEIGHT)]]),
    });
    expect(await slicesOver(stand).read(groupNamed("space"))).toEqual({
      ok: true,
      value: { ...NO_USE, caps: { ...NO_CAPS, ioWeight: OTHER_IO_WEIGHT }, scopes: [] },
    });
  });

  test("a value systemd writes that is not one is refused naming the property", async () => {
    const stand = await standIn({ folder, shown: shownFor([...NOT_RUNNING, ["TasksMax", "lots"]]) });
    expect(await slicesOver(stand).read(groupNamed("space"))).toEqual({
      ok: false,
      error: expect.stringContaining("TasksMax"),
    });
  });
});
