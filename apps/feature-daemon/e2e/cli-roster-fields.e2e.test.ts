import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { until } from "./_holder-activity-rig.ts";
import { type RosterDaemon, rosterDaemon, standInDaemon } from "./_roster-rig.ts";
import { stopRunSlices } from "./_seat-run-slices.ts";

// A real holder, a daemon holding its own seats, and a stand-in that records the list request.

const TEST_MS = 60_000;
const SETUP_MS = 120_000;
const ID_LENGTH = 10;
/** What `false` exits with. */
const FALSE_EXIT_CODE = 1;
const FIFTY = 50;
const NUMBERED_SEAT = /seat-\d+/gu;
const PLAIN_IDLE = /seat-01 +idle +running/u;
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

describe("launch metadata in list --json", () => {
  test("list preserves the launch folder, group and status activity even after exit", async () => {
    const rows = new Map((await rig().cli.rows()).map((row) => [row.seat, row]));
    expect(rows.get("spawned")).toMatchObject({ workDir: folderOf("spawned") });
    expect(rows.get("declared")).toMatchObject({ workDir: folderOf("declared") });
    expect(rows.get("nowhere")).toMatchObject({ workDir: REPOSITORY });
    expect(rows.get("grouped")).toMatchObject({ workDir: folderOf("grouped"), group: GROUP });
    expect(rows.get("declared-grouped")).toMatchObject({
      workDir: folderOf("declared-grouped"),
      group: GROUP,
    });
    expect(await rig().statusActivity("exited")).toBe("dead");
    expect(rows.get("exited")).toMatchObject({
      exited: true,
      activity: "dead",
      exitCode: FALSE_EXIT_CODE,
      workDir: folderOf("exited"),
    });
    const readings = await rig().activityReadings("spawned");
    expect(readings.at(-1) ?? "never read").toEndWith("matches");
    expect(rows.get("spawned")?.activity).toBeOneOf(ACTIVITIES);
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
  test("the client reads the appended fields without displacing the legacy prefix", async () => {
    const rows = await rig().rawRows();
    const spawned = rows.find((row) => row.seat === "spawned");
    expect(spawned).toBeDefined();
    expect(Object.keys(spawned ?? {})).not.toContain("group");
    const seats = await clientRows(rig().rig.host);
    for (const row of rows) {
      const keys = Object.keys(row);
      const legacy = keys.filter((key) => LEGACY_FIELDS.includes(key));
      expect(keys.slice(0, legacy.length)).toEqual(legacy);
      expect(keys.slice(legacy.length).every((key) => ADDED_FIELDS.includes(key))).toBe(true);
      expect(keys).toContain("activity");
      expect(seats.find((seat) => seat.seat === row.seat)).toMatchObject({
        workDir: row.workDir,
        group: row.group,
        id: row.id,
      });
    }
    const grouped = seats.find((row) => row.seat === "grouped");
    expect(grouped).toMatchObject({ workDir: folderOf("grouped"), group: GROUP });
    expect(grouped?.id).toMatch(SEAT_ID_PATTERN);
    expect(grouped?.activity).toBeOneOf<string | undefined>(ACTIVITIES);
    expect(seats.find((row) => row.seat === "exited")?.activity).toBe("dead");
    const statusById = await rig().cli.succeeded(["status", grouped?.id ?? ""]);
    expect(statusById).toMatchObject({ seat: grouped?.id });
  });
});

test("a new daemon taking over running seats keeps each seat's folder and group", async () => {
  const before = await rig().row("grouped");
  await rig().rig.restart();
  const after = await until(async () => {
    const rows = await rig().cli.rows();
    if (
      rows.some((row) => row.seat === "grouped" && row.pid === before.pid && row.exited === false) &&
      rows.some((row) => row.seat === "declared") &&
      rows.some((row) => row.seat === "nowhere")
    ) {
      return rows;
    }
  }, "the new daemon to take the grouped seat over");
  expect(after.find((row) => row.seat === "grouped")).toMatchObject({
    workDir: folderOf("grouped"),
    group: GROUP,
  });
  expect(after.find((row) => row.seat === "declared")?.workDir).toBe(folderOf("declared"));
  expect(after.find((row) => row.seat === "nowhere")?.workDir).toBe(REPOSITORY);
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
      expect(JSON.parse(json.out.trim()).result.seats).toEqual(fiftySeats);
      const text = await standIn.run(["list"]);
      expect(text.code).toBe(0);
      expect(text.err).toBe("");
      expect([...(text.out.match(NUMBERED_SEAT) ?? [])].sort()).toEqual(fiftySeats.map(({ seat }) => seat));
      expect(text.out).toMatch(PLAIN_IDLE);
      expect(standIn.verbs()).toEqual([{ verb: "list" }, { verb: "list" }]);
    } finally {
      await standIn.close();
    }
  });

  test("a future activity reads as unknown to the client, but --json preserves the entire new reply", async () => {
    const rows: JsonObject[] = [
      {
        seat: "pondering",
        pid: 4101,
        exited: false,
        workDir: "/srv/a",
        activity: "pondering",
        later: { kept: [1, 2] },
      },
      { seat: "busy", pid: 4102, exited: false, workDir: "/srv/b", group: "pool", activity: "working" },
      { seat: "gone", pid: 4103, exited: true, exitCode: 2, activity: "dead" },
    ];
    const reply = { seats: rows, laterTop: "kept" };
    const standIn = await standInDaemon({ capabilities: [], listResult: reply });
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
        expect.objectContaining({ seat: "gone", exitCode: 2, activity: "dead" }),
      ]);
      const run = await standIn.run(["list", "--json"]);
      expect(run.code).toBe(0);
      expect(run.out).toBe(`${JSON.stringify({ ok: true, command: "list", result: reply })}\n`);
    } finally {
      client.close();
      await standIn.close();
    }
  });
});
