import { afterAll, beforeAll, expect, test } from "@seatd/host/_linux-tests";
import { type HolderActivityRig, holderActivityRig, until } from "./_holder-activity-rig.ts";
import {
  ancestorFolder,
  type Caps,
  capFlags,
  capsInFiles,
  cgroupFile,
  cgroupOf,
  cpuUsageUsec,
  deniedFor,
  MALFORMED_REFUSAL,
  pidOf,
  SLEEP_SECONDS,
  scopeFolder,
  seatGroupsCli,
} from "./_seat-groups-cli.ts";
import { stopRunSlices } from "./_seat-run-slices.ts";

/*
 * Seat groups as a caller uses them: `seatd` commands against a daemon and terminal holder on a private root, real
 * systemd user scopes and slices, and the cgroup files the kernel keeps for them read back. A group is a user slice,
 * `app-seatd-<group>.slice`, that systemd nests by its dashes inside `app-seatd.slice`, where a seat with no group runs, so
 * a seat in `a-b` runs inside `a`'s slice and every seat stays under `app-seatd.slice`. Every group this file makes sits inside one
 * group of its own, so stopping that one slice at the end stops every slice and scope it made, and its caps' drop-ins
 * are removed by their exact names.
 */

const TEST_MS = 60_000;
const SETUP_MS = 30_000;
const ID_LENGTH = 10;
/** The one group every group of this run sits in. Lower case hex, so it is a group name whatever the id. */
const RUN = `t${crypto.randomUUID().replaceAll("-", "").slice(0, ID_LENGTH)}`;
/** Each seat's memory ceiling for this daemon, and a group's MemoryHigh ceiling, so a cap above one can be asked. */
const SETTINGS: Readonly<Record<string, string>> = Object.fromEntries([
  ["SEATD_SEAT_MEMORY_HIGH", "768M"],
  ["SEATD_SEAT_MEMORY_MAX", "1G"],
  ["SEATD_GROUP_MEMORY_HIGH_CEILING", "16G"],
]);
/** The CPU and IO weight systemd gives a unit that sets none. */
const DEFAULT_WEIGHT = 100;
const GIBIBYTE = 1_073_741_824;
/** A group's caps as a caller writes them, and the same in the units the slice's files and `groupStatus` hold. */
const GROUP_CAPS_WRITTEN = {
  memoryHigh: "8G",
  memoryMax: "12G",
  cpuQuota: "400%",
  tasksMax: "4096",
  cpuWeight: "50",
  ioWeight: "40",
};
const GROUP_CAPS = {
  memoryHigh: 8_589_934_592,
  memoryMax: 12_884_901_888,
  cpuQuota: 400,
  tasksMax: 4096,
  cpuWeight: 50,
  ioWeight: 40,
};
/** A seat's own caps as its spawn asks them, and the same in the units its scope's files hold. */
const SEAT_LIMITS = {
  memoryHigh: "384M",
  memoryMax: "512M",
  cpuQuota: "100%",
  tasksMax: 256,
  cpuWeight: 20,
  ioWeight: 20,
};
const SEAT_CAPS = {
  memoryHigh: 402_653_184,
  memoryMax: 536_870_912,
  cpuQuota: 100,
  tasksMax: 256,
  cpuWeight: 20,
  ioWeight: 20,
};
const NO_CAPS: Readonly<Record<string, null>> = Object.fromEntries(
  Object.keys(GROUP_CAPS).map((name) => [name, null]),
);
const FOUR_GIBIBYTES = 4_294_967_296;
const THREE_GIBIBYTES = 3_221_225_472;
const UNGROUPED_SCOPE = /\/app\.slice\/app-seatd\.slice\/seatd-spawn-ungrouped-[^/]+\.scope$/u;

let rig: HolderActivityRig | undefined;

const { seatd, succeeded, groupStatus, spawnSleeper, sleeperRequest, listed, workDir } = seatGroupsCli(() => {
  if (rig === undefined) {
    throw new Error("the daemon did not start");
  }
  return rig;
});

beforeAll(async () => {
  rig = await holderActivityRig(SETTINGS);
}, SETUP_MS);

afterAll(async () => {
  try {
    await rig?.close();
  } finally {
    await stopRunSlices(RUN);
  }
}, SETUP_MS);

test(
  "a seat in group a-b runs inside group a's slice, under the caps its group and its own spawn set",
  async () => {
    const outer = `${RUN}-caps`;
    const inner = `${outer}-programs`;
    await succeeded(["groupSet", outer, ...capFlags(GROUP_CAPS_WRITTEN)]);
    const pid = await spawnSleeper("capped", { group: inner, limits: SEAT_LIMITS });
    const cgroup = await cgroupOf(pid);
    expect(cgroup).toMatch(
      new RegExp(
        `/app\\.slice/app-seatd\\.slice/app-seatd-${RUN}\\.slice/app-seatd-${outer}\\.slice/app-seatd-${inner}\\.slice/seatd-spawn-capped-[^/]+\\.scope$`,
        "u",
      ),
    );
    expect(await capsInFiles(ancestorFolder(cgroup, `app-seatd-${outer}.slice`))).toEqual(GROUP_CAPS);
    expect(await capsInFiles(scopeFolder(cgroup))).toEqual(SEAT_CAPS);
  },
  TEST_MS,
);

test(
  "groupStatus answers the memory, CPU time, tasks, caps and seats its group's slice holds",
  async () => {
    const outer = `${RUN}-use`;
    const inner = `${outer}-sessions`;
    await succeeded(["groupSet", outer, "--memory-high", "2G", "--cpu-quota", "150%", "--tasks-max", "512"]);
    const pid = await spawnSleeper("measured", { group: inner });
    const cgroup = await cgroupOf(pid);
    const folder = ancestorFolder(cgroup, `app-seatd-${outer}.slice`);
    const memoryBefore = Number(await cgroupFile(folder, "memory.current"));
    const cpuBefore = await cpuUsageUsec(folder);
    const status = await groupStatus(outer);
    const memoryAfter = Number(await cgroupFile(folder, "memory.current"));
    const cpuAfter = await cpuUsageUsec(folder);
    expect(status.group).toBe(outer);
    expect(status.slice).toBe(`app-seatd-${outer}.slice`);
    expect(status.isActive).toBe(true);
    expect(status.memoryBytes).toBeGreaterThanOrEqual(Math.min(memoryBefore, memoryAfter));
    expect(status.memoryBytes).toBeLessThanOrEqual(Math.max(memoryBefore, memoryAfter));
    expect(status.memoryBytes).toBeGreaterThan(0);
    expect(status.cpuUsec).toBeGreaterThanOrEqual(cpuBefore);
    expect(status.cpuUsec).toBeLessThanOrEqual(cpuAfter);
    expect(status.tasks).toBe(Number(await cgroupFile(folder, "pids.current")));
    // A weight the group never set reads null, which the files hold as systemd's default.
    expect<Caps>({
      ...status.caps,
      cpuWeight: status.caps.cpuWeight ?? DEFAULT_WEIGHT,
      ioWeight: status.caps.ioWeight ?? DEFAULT_WEIGHT,
    }).toEqual(await capsInFiles(folder));
    expect<Caps>(status.caps).toEqual({ ...NO_CAPS, memoryHigh: 2 * GIBIBYTE, cpuQuota: 150, tasksMax: 512 });
    expect(status.seats).toEqual([{ seat: "measured", group: inner, scope: cgroup.split("/").at(-1) ?? "" }]);
    const innerStatus = await groupStatus(inner);
    expect(innerStatus.seats.map((seat) => seat.seat)).toEqual(["measured"]);
    expect<Caps>(innerStatus.caps).toEqual(NO_CAPS);
  },
  TEST_MS,
);

test(
  "a cap above the daemon's ceiling is refused with the reason, and nothing is changed or started",
  async () => {
    const group = `${RUN}-ceiling`;
    await succeeded(["groupSet", group, "--memory-high", "4G"]);
    expect(await seatd(["groupSet", group, "--memory-high", "32G"])).toMatchObject(
      deniedFor("SEATD_GROUP_MEMORY_HIGH_CEILING"),
    );
    // Removing a cap the daemon bounds would leave the group above its ceiling, with no cap at all.
    expect(await seatd(["groupSet", group, "--memory-high", "none"])).toMatchObject(
      deniedFor("SEATD_GROUP_MEMORY_HIGH_CEILING"),
    );
    expect(await seatd(["groupSet", group, "--cpu-weight", "200"])).toMatchObject(
      deniedFor("SEATD_GROUP_CPU_WEIGHT_CEILING"),
    );
    expect((await groupStatus(group)).caps).toMatchObject({ memoryHigh: FOUR_GIBIBYTES, cpuWeight: null });
    const tooBig = sleeperRequest("too-big", { group, limits: { memoryMax: "2G" } });
    expect(await seatd(["spawn"], tooBig)).toMatchObject(deniedFor("SEATD_SEAT_MEMORY_MAX"));
    const tooHeavy = sleeperRequest("too-heavy", { limits: { ioWeight: DEFAULT_WEIGHT + 1 } });
    expect(await seatd(["spawn"], tooHeavy)).toMatchObject(deniedFor("SEATD_SEAT_IO_WEIGHT"));
    expect(await listed()).not.toContain("too-big");
    expect(await listed()).not.toContain("too-heavy");
    expect((await groupStatus(group)).seats).toEqual([]);
  },
  TEST_MS,
);

test(
  "a group name systemd could not nest, and a cap that is not a value, are refused as malformed",
  async () => {
    for (const name of ["Upper", "a--b", "-a", "a-", "a.b", "a b", ""]) {
      const refused = await seatd(["groupStatus", name]);
      expect(refused.exitCode).not.toBe(0);
    }
    const doubleDash = await seatd(["spawn"], sleeperRequest("misplaced", { group: `${RUN}--x` }));
    expect(doubleDash).toMatchObject(MALFORMED_REFUSAL);
    for (const [flag, value] of [
      ["--memory-high", "lots"],
      ["--memory-max", "50%"],
      ["--cpu-quota", "4"],
      ["--tasks-max", "-1"],
      ["--cpu-weight", "0"],
      ["--io-weight", "10001"],
    ] as const) {
      expect(await seatd(["groupSet", `${RUN}-malformed`, flag, value])).toMatchObject(MALFORMED_REFUSAL);
    }
  },
  TEST_MS,
);

test(
  "a cap set to none is removed, so the group's slice has no cap of that kind and its default weight",
  async () => {
    // This daemon bounds a group's MemoryHigh, so removing that one cap is refused; every other cap is removed here.
    const group = `${RUN}-uncapped`;
    const caps = {
      memoryHigh: "3G",
      memoryMax: "6G",
      cpuQuota: "200%",
      tasksMax: "300",
      cpuWeight: "30",
      ioWeight: "30",
    };
    await succeeded(["groupSet", group, ...capFlags(caps)]);
    const cgroup = await cgroupOf(await spawnSleeper("uncapped", { group }));
    const folder = ancestorFolder(cgroup, `app-seatd-${group}.slice`);
    const removed = {
      memoryMax: "none",
      cpuQuota: "none",
      tasksMax: "none",
      cpuWeight: "none",
      ioWeight: "none",
    };
    await succeeded(["groupSet", group, ...capFlags(removed)]);
    expect(await capsInFiles(folder)).toEqual({
      ...NO_CAPS,
      memoryHigh: THREE_GIBIBYTES,
      cpuWeight: DEFAULT_WEIGHT,
      ioWeight: DEFAULT_WEIGHT,
    });
    expect<Caps>((await groupStatus(group)).caps).toEqual({ ...NO_CAPS, memoryHigh: THREE_GIBIBYTES });
  },
  TEST_MS,
);

test(
  "a group whose seats have all ended keeps its slice and its caps, and reads no seats",
  async () => {
    const group = `${RUN}-emptied`;
    await succeeded(["groupSet", group, "--memory-high", "1G"]);
    const cgroup = await cgroupOf(await spawnSleeper("leaving", { group }));
    const folder = ancestorFolder(cgroup, `app-seatd-${group}.slice`);
    await succeeded(["stop", "leaving"]);
    const emptied = await until(async () => {
      const status = await groupStatus(group);
      if (status.seats.length === 0 && status.tasks === 0) {
        return status;
      }
    }, "the group's last seat to end");
    expect(emptied.isActive).toBe(true);
    expect(emptied.caps.memoryHigh).toBe(GIBIBYTE);
    expect(Number(await cgroupFile(folder, "memory.high"))).toBe(GIBIBYTE);
    // The ended scope's memory leaves the slice for a while after its seat is gone, so the slice's memory is read on
    // both sides of the status. One equal reading failed in the check machine on November 18, 2026.
    const memoryBefore = Number(await cgroupFile(folder, "memory.current"));
    const status = await groupStatus(group);
    const memoryAfter = Number(await cgroupFile(folder, "memory.current"));
    expect(status.memoryBytes).toBeGreaterThanOrEqual(Math.min(memoryBefore, memoryAfter));
    expect(status.memoryBytes).toBeLessThanOrEqual(Math.max(memoryBefore, memoryAfter));
  },
  TEST_MS,
);

test(
  "a seat with no group runs directly in app-seatd.slice, inside the fleet's outer slice",
  async () => {
    const cgroup = await cgroupOf(await spawnSleeper("ungrouped"));
    expect(cgroup).toMatch(UNGROUPED_SCOPE);
  },
  TEST_MS,
);

test(
  "declare and start take a group, and a declared seat starts in its group every time",
  async () => {
    const declaredGroup = `${RUN}-declared`;
    const startedGroup = `${RUN}-started`;
    const declaration = ["--provider", "/usr/bin/sleep", "--work-dir", workDir(), "--group", declaredGroup];
    await succeeded(["declare", "declared", ...declaration, "--", SLEEP_SECONDS]);
    const first = pidOf(await succeeded(["start", "declared"]));
    expect(await cgroupOf(first)).toContain(`/app-seatd-${declaredGroup}.slice/seatd-spawn-declared-`);
    await succeeded(["stop", "declared"]);
    const again = pidOf(await succeeded(["start", "declared"]));
    expect(await cgroupOf(again)).toContain(`/app-seatd-${declaredGroup}.slice/seatd-spawn-declared-`);
    await succeeded(["stop", "declared"]);
    const moved = pidOf(await succeeded(["start", "declared", "--group", startedGroup]));
    expect(await cgroupOf(moved)).toContain(`/app-seatd-${startedGroup}.slice/seatd-spawn-declared-`);
    expect((await groupStatus(startedGroup)).seats.map((seat) => seat.seat)).toEqual(["declared"]);
  },
  TEST_MS,
);
