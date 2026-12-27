import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, afterEach, expect, test } from "@seatd/host/_linux-tests";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { ListResult } from "@seatd/protocol/verb-results-roster";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { DEADLINE, launchKey, ready, settle } from "./_managed-pipe.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "./_plain-daemon.ts";
import { ancestorFolder, cgroupFile, cgroupOf, scopeFolder } from "./_seat-groups-cli.ts";
import { stopRunSlices } from "./_seat-run-slices.ts";

/*
 * A managed session in the group its launch names, on real systemd: where the kernel says its processes are, before
 * and after the daemon is replaced. Every group here sits inside one of this run's own, whose slice is stopped at the
 * end.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;
const ID_LENGTH = 10;
const RUN = `t${crypto.randomUUID().replaceAll("-", "").slice(0, ID_LENGTH)}`;
afterAll(() => stopRunSlices(RUN), DEADLINE);
const GROUP = `${RUN}-sessions`;
const SLICE = `app-seatd-${GROUP}.slice`;
const TWO_GIBIBYTES = 2_147_483_648;
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const SETTINGS: Readonly<Record<string, string>> = { [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER };
const SEAT = "writer";
const TERMINAL = "writer-tty";

type Launch = Extract<ManagedRequest, { op: "launch" }>;

async function home(): Promise<PlainPlace> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  return place;
}
async function boot(place: PlainPlace): Promise<PlainDaemon> {
  const daemon = await bootPlainDaemon(place, SETTINGS);
  cleanups.add(() => daemon.close());
  return daemon;
}
function launchIn(place: PlainPlace, template: Partial<Launch["template"]> = {}): Launch & { group: string } {
  return {
    op: "launch",
    launchKey,
    session: "run-a:writer",
    seat: SEAT,
    group: GROUP,
    template: {
      id: "cat",
      workspace: "shared",
      cwd: place.home,
      argv: ["/bin/cat"],
      adapter: "raw",
      ...template,
    },
  };
}
async function rowOf(host: SeatdClient, seat: string): Promise<ListResult["seats"][number]> {
  return await until(
    async () => unwrap(await host.list()).seats.find((row) => row.seat === seat && row.pid !== undefined),
    `the seat ${seat}`,
  );
}
/** The cgroup of a seat's process once it is in the seat's own scope: a test run in a seat starts it in that seat's. */
async function placeOf(seat: string, pid: ListResult["seats"][number]["pid"]): Promise<string> {
  return await until(async () => {
    const cgroup = await cgroupOf(Number(pid));
    if (cgroup.split("/").at(-1)?.startsWith(`seatd-spawn-${seat}-`) === true) {
      return cgroup;
    }
  }, `the scope of ${seat}`);
}
/** The names of the programs in a scope, as the kernel lists its processes. */
async function programsIn(cgroup: string): Promise<readonly string[]> {
  const pids = (await cgroupFile(scopeFolder(cgroup), "cgroup.procs")).split("\n");
  return await Promise.all(pids.map(async (pid) => (await Bun.file(`/proc/${pid}/comm`).text()).trim()));
}

test(
  "a session runs in its launch's group and under the group's cap, also once another daemon has adopted it",
  async () => {
    const place = await home();
    const first = await boot(place);
    unwrap(await first.host.groupSet(GROUP, { memoryMax: "2G" }));
    const asked = launchIn(place);
    expect(unwrap(await managed(first.host, asked)).group).toBe(GROUP);
    await ready(first.host);
    const { pid } = await rowOf(first.host, SEAT);
    const cgroup = await placeOf(SEAT, pid);
    expect(cgroup).toContain(`/${SLICE}/seatd-spawn-${SEAT}-`);
    // The program is there with its launcher, and the kernel holds the group's cap over both.
    expect(await programsIn(cgroup)).toContain("cat");
    expect(await cgroupFile(ancestorFolder(cgroup, SLICE), "memory.max")).toBe(String(TWO_GIBIBYTES));
    await first.kill();

    const { host } = await boot(place);
    const adopted = await ready(host);
    expect(adopted.group).toBe(GROUP);
    expect(await rowOf(host, SEAT)).toMatchObject({ pid, group: GROUP });
    expect(await placeOf(SEAT, pid)).toBe(cgroup);
    const scope = cgroup.split("/").at(-1) ?? "";
    expect(unwrap(await host.groupStatus(GROUP)).seats).toEqual([{ seat: SEAT, group: GROUP, scope }]);

    const { group: _group, ...ungrouped } = asked;
    for (const other of [{ ...asked, group: `${RUN}-other` }, ungrouped]) {
      expect(await managed(host, other)).toMatchObject({
        ok: false,
        error: { reason: "launch key conflict" },
      });
    }
    expect(unwrap(await managed(host, asked)).episode).toBe(adopted.episode);
    await settle(host, adopted.episode);
  },
  TEST_MS,
);

test(
  "a session that comes back is in its launch's group again, under the group's cap",
  async () => {
    const place = await home();
    const { host } = await boot(place);
    unwrap(await host.groupSet(GROUP, { memoryMax: "2G" }));
    unwrap(await managed(host, { ...launchIn(place), restore: true }));
    const first = await ready(host);
    const { pid } = await rowOf(host, SEAT);
    const before = await placeOf(SEAT, pid);
    process.kill(Number(pid), "SIGKILL");
    await until(async () => {
      const row = unwrap(await managed(host, { op: "inspect", launchKey }));
      return (row.source !== first.source && row.status === "ready") || undefined;
    }, "the session to come back");
    const { episode, group } = await ready(host);
    expect(group).toBe(GROUP);
    const cgroup = await placeOf(SEAT, (await rowOf(host, SEAT)).pid);
    expect(cgroup).toContain(`/${SLICE}/seatd-spawn-${SEAT}-`);
    expect(cgroup).not.toBe(before);
    expect(await cgroupFile(ancestorFolder(cgroup, SLICE), "memory.max")).toBe(String(TWO_GIBIBYTES));
    await settle(host, episode);
  },
  TEST_MS,
);

test(
  "the terminal of a session runs in the session's group as well",
  async () => {
    const place = await home();
    const { host } = await boot(place);
    unwrap(await managed(host, launchIn(place, { argv: ["/bin/sleep", "600"], adapter: "terminal" })));
    const { episode } = await ready(host);
    for (const seat of [SEAT, TERMINAL]) {
      const { pid } = await rowOf(host, seat);
      expect(await placeOf(seat, pid)).toContain(`/${SLICE}/seatd-spawn-${seat}-`);
    }
    await settle(host, episode);
  },
  TEST_MS,
);
