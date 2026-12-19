import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { until } from "./_holder-activity-rig.ts";
import { type RosterDaemon, rosterDaemon, standInDaemon } from "./_roster-rig.ts";
import { stopRunSlices } from "./_seat-run-slices.ts";

/*
 * `seatd list --json` says, for every seat, the folder its program was launched in, its resource group and what
 * it is doing, in the one `list` call, and a client of this build or an earlier one reads the reply. A real daemon
 * and terminal holder on a private root, real seats that sleep, a second private daemon that keeps its seats'
 * terminals itself, and a daemon played by hand where only the requests a command sends are under test.
 */

const TEST_MS = 60_000;
const SETUP_MS = 120_000;
const ID_LENGTH = 10;
/** What `false` exits with. */
const FALSE_EXIT_CODE = 1;
const FIFTY = 50;
const FIRST_PID = 50_000;
const NAME_DIGITS = 2;

setDefaultTimeout(TEST_MS);

const REPOSITORY = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
/** The legacy's fields, which every row keeps first. */
const LEGACY_FIELDS = ["seat", "pid", "exited", "episodeLabel", "exitCode", "signal"];
/** What the port appends after them, each only where it applies, as 09-wire-protocol.md lists a `list` row. */
const ADDED_FIELDS = [
  "workDir",
  "group",
  "activity",
  "work",
  "io",
  "launchedAs",
  "inbox",
  "assessedActivity",
  "hostSession",
  "requester",
  "id",
  "kind",
  "ephemeral",
  "tags",
];
const ACTIVITIES = ["working", "idle", "waiting", "dead", "unknown"];
const SEAT_ID_PATTERN = /^seat_[1-9]\d*$/u;
/** A group of this run's own, so no slice another run or the fleet uses is touched. */
const GROUP = `r${crypto.randomUUID().replaceAll("-", "").slice(0, ID_LENGTH)}`;
const FOLDER_NAMES = ["spawned", "declared", "exited", "grouped", "declared-grouped"] as const;
/** The seats of the daemon that keeps their terminals itself: bash at its prompt, spawned and declared. */
const QUIET_SEATS = ["quiet-spawned", "quiet-declared"] as const;

let daemon: RosterDaemon | undefined;
const folders = new Map<string, string>();

function rig(): RosterDaemon {
  if (daemon === undefined) {
    throw new Error("the daemon did not start");
  }
  return daemon;
}

function folderOf(name: (typeof FOLDER_NAMES)[number]): string {
  const folder = folders.get(name);
  if (folder === undefined) {
    throw new Error(`no folder ${name}`);
  }
  return folder;
}

beforeAll(async () => {
  const started = await rosterDaemon();
  daemon = started;
  for (const name of FOLDER_NAMES) {
    folders.set(name, await started.folder(`work/${name}`));
  }
  const { succeeded, spawnSleeper } = started.cli;
  await spawnSleeper("spawned", { workDir: folderOf("spawned"), episodeLabel: "ep-spawned" });
  await succeeded([
    "declare",
    "declared",
    "--provider",
    "sleep",
    "--work-dir",
    folderOf("declared"),
    "--",
    "300",
  ]);
  await succeeded(["start", "declared"]);
  await succeeded(["spawn"], { seat: "exited", provider: "false", workDir: folderOf("exited") });
  await spawnSleeper("grouped", { workDir: folderOf("grouped"), group: GROUP });
  const declaredGrouped = ["--work-dir", folderOf("declared-grouped"), "--group", GROUP, "--", "300"];
  await succeeded(["declare", "declared-grouped", "--provider", "sleep", ...declaredGrouped]);
  await succeeded(["start", "declared-grouped"]);
  await succeeded(["spawn"], { seat: "nowhere", provider: "sleep", extraArgs: ["300"] });
  await until(
    async () => (await started.row("exited")).exited === true || undefined,
    "the seat that exits to exit",
  );
}, SETUP_MS);

afterAll(async () => {
  try {
    await daemon?.rig.close();
  } finally {
    await stopRunSlices(GROUP);
  }
});

/** Whether a `status` result finds the seat quiet: no recent output, and no CPU used since the last sample. */
function isQuiet(result: JsonValue): boolean {
  if (!(isJsonObjectValue(result) && isJsonObjectValue(result.activity))) {
    return false;
  }
  const { source, evidence } = result.activity;
  return source !== "output" && isJsonObjectValue(evidence) && evidence.cpuDeltaTicks === 0;
}

/** The rows a client reads from `list`, or why it read none. */
async function clientRows(client: SeatdClient): Promise<readonly SeatRow[]> {
  const listed = await client.list();
  if (!listed.ok) {
    throw new Error(`the client's list failed: ${JSON.stringify(listed.error)}`);
  }
  return listed.value.seats;
}

describe("where each seat works", () => {
  test("a spawned seat and a declared one name the folder their program was launched in", async () => {
    expect((await rig().row("spawned")).workDir).toBe(folderOf("spawned"));
    expect((await rig().row("declared")).workDir).toBe(folderOf("declared"));
  });

  test("a spawn that names no folder runs in the daemon's own, and its row says so", async () => {
    expect((await rig().row("nowhere")).workDir).toBe(REPOSITORY);
  });

  test("a seat whose program exited keeps its folder while the daemon lists it", async () => {
    expect(await rig().row("exited")).toMatchObject({
      exited: true,
      exitCode: FALSE_EXIT_CODE,
      workDir: folderOf("exited"),
    });
  });
});

describe("each seat's resource group", () => {
  test("a seat in a group names it, from its spawn and from its declaration", async () => {
    expect((await rig().row("grouped")).group).toBe(GROUP);
    expect((await rig().row("declared-grouped")).group).toBe(GROUP);
  });

  test("the daemon sends no group for a seat in none", async () => {
    const spawned = (await rig().rawRows()).find((row) => row.seat === "spawned");
    expect(spawned).toBeDefined();
    expect(Object.keys(spawned ?? {})).not.toContain("group");
  });
});

describe("what each seat is doing", () => {
  test("a running seat's activity is the state status reports for it", async () => {
    const readings = await rig().activityReadings("spawned");
    expect(readings.at(-1) ?? "never read").toEndWith("matches");
    expect((await rig().row("spawned")).activity).toBeOneOf(ACTIVITIES);
  });

  test("an exited seat is dead in its row, as status says", async () => {
    expect(await rig().statusActivity("exited")).toBe("dead");
    expect((await rig().row("exited")).activity).toBe("dead");
  });
});

describe("a daemon that keeps its seats' terminals itself", () => {
  let local: RosterDaemon | undefined;
  const localRig = (): RosterDaemon => {
    if (local === undefined) {
      throw new Error("the daemon that keeps the terminals did not start");
    }
    return local;
  };

  beforeAll(async () => {
    local = await rosterDaemon(Object.fromEntries([["SEATD_TERMINAL_HOLDER", "off"]]));
    const { succeeded } = local.cli;
    const workDir = await local.folder("work/quiet");
    await succeeded(["spawn"], { seat: "quiet-spawned", provider: "bash", workDir });
    await succeeded(["declare", "quiet-declared", "--provider", "bash", "--work-dir", workDir]);
    await succeeded(["start", "quiet-declared"]);
    for (const seat of QUIET_SEATS) {
      await until(async () => {
        if (isQuiet(await localRig().cli.succeeded(["status", seat]))) {
          return true;
        }
      }, `${seat}'s shell to sit quiet at its prompt`);
    }
  }, SETUP_MS);

  afterAll(async () => {
    await local?.rig.close();
  });

  test("a quiet seat's activity is the state status reports for it, spawned or declared", async () => {
    for (const seat of QUIET_SEATS) {
      const readings = await localRig().activityReadings(seat);
      expect(readings.at(-1) ?? "never read").toEndWith("matches");
    }
  });
});

describe("a reply grows at its end", () => {
  test("every row the daemon sends keeps the legacy's fields first, as it always sent them, and the new ones after", async () => {
    for (const row of await rig().rawRows()) {
      const keys = Object.keys(row);
      const legacy = keys.filter((key) => LEGACY_FIELDS.includes(key));
      expect(keys.slice(0, legacy.length)).toEqual(legacy);
      expect(keys.slice(legacy.length).every((key) => ADDED_FIELDS.includes(key))).toBe(true);
      expect(keys).toContain("activity");
    }
  });

  test("the client reads each seat's folder, group and activity", async () => {
    const seats = await clientRows(rig().rig.host);
    const grouped = seats.find((row) => row.seat === "grouped");
    expect(grouped).toMatchObject({ workDir: folderOf("grouped"), group: GROUP });
    expect(grouped?.id).toMatch(SEAT_ID_PATTERN);
    expect(grouped?.activity).toBeOneOf<string | undefined>(ACTIVITIES);
    expect(seats.find((row) => row.seat === "exited")?.activity).toBe("dead");
    const statusById = await rig().cli.succeeded(["status", grouped?.id ?? ""]);
    expect(statusById).toMatchObject({ seat: grouped?.id });
  });
});

describe("a new daemon that takes running seats over", () => {
  test("keeps each seat's folder and group", async () => {
    const before = await rig().row("grouped");
    await rig().rig.restart();
    const after = await until(
      async () => [await rig().row("grouped")].find((row) => row.pid === before.pid && row.exited === false),
      "the new daemon to take the grouped seat over",
    );
    expect(after).toMatchObject({ workDir: folderOf("grouped"), group: GROUP });
    expect((await rig().row("declared")).workDir).toBe(folderOf("declared"));
    expect((await rig().row("nowhere")).workDir).toBe(REPOSITORY);
  });
});

describe("one list call answers for every seat", () => {
  const fiftySeats = Array.from({ length: FIFTY }, (_, index) => ({
    seat: `seat-${String(index).padStart(NAME_DIGITS, "0")}`,
    pid: FIRST_PID + index,
    exited: false,
    workDir: "/",
    activity: ACTIVITIES[index % ACTIVITIES.length] ?? "unknown",
  }));

  test("list and list --json over fifty seats each send one request, list, and show every seat", async () => {
    const standIn = await standInDaemon({ capabilities: [], listResult: { seats: fiftySeats } });
    try {
      const json = await standIn.run(["list", "--json"]);
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out.trim()).result.seats).toHaveLength(FIFTY);
      const text = await standIn.run(["list"]);
      expect(text.code).toBe(0);
      expect(text.out).toContain("seat-49");
      expect(standIn.verbs()).toEqual([{ verb: "list" }, { verb: "list" }]);
    } finally {
      await standIn.close();
    }
  });

  test("the client reads an activity it does not know as unknown, and every other field as sent", async () => {
    const rows: JsonObject[] = [
      { seat: "pondering", pid: 4101, exited: false, workDir: "/srv/a", activity: "pondering" },
      { seat: "busy", pid: 4102, exited: false, workDir: "/srv/b", group: "pool", activity: "working" },
    ];
    const standIn = await standInDaemon({ capabilities: [], listResult: { seats: rows } });
    const client = await standIn.client();
    try {
      expect(await clientRows(client)).toEqual([
        expect.objectContaining({
          seat: "pondering",
          workDir: "/srv/a",
          group: undefined,
          activity: "unknown",
        }),
        expect.objectContaining({ seat: "busy", workDir: "/srv/b", group: "pool", activity: "working" }),
      ]);
    } finally {
      client.close();
      await standIn.close();
    }
  });
});
