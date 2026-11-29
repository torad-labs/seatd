import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { WORK_LABEL_CAPABILITY } from "@seatd/protocol/work-label";
import { probeSchema } from "#adapters/sqlite/_schema-probe.ts";
import { DECLARATION_WORK_MIGRATION_SQL } from "#adapters/sqlite/declaration.sqlite.ts";
import { SEATD_MIGRATIONS } from "#adapters/sqlite/migrations.ts";
import { until } from "./_holder-activity-rig.ts";
import { cliOn } from "./_rich-cli.ts";
import { type RosterDaemon, rosterDaemon, standInDaemon } from "./_roster-rig.ts";
import { MALFORMED_REFUSAL, pidOf } from "./_seat-groups-cli.ts";

/*
 * A caller names the work a seat belongs to with a work label, on `seatd declare`, `seatd start` and a spawn's JSON.
 * seatd keeps it on the declaration and in the seat's tag, shows it as `work` on the seat's list row and in `seatd
 * status`, and refuses anything that is not a label before it stores or launches anything. A real daemon and
 * terminal holder on a private root, real seats that sleep, and a daemon played by hand where only what a command
 * sends is under test.
 */

const TEST_MS = 90_000;
const SETUP_MS = 120_000;
const LONGEST = 64;
const LONGEST_LABEL = `a${"b1._/-".repeat(LONGEST)}`.slice(0, LONGEST);
/** What is not a label, each refused before anything is stored. */
const NOT_LABELS: readonly string[] = [
  `${LONGEST_LABEL}z`,
  "Feature/x",
  "two words",
  "feat:x",
  ".hidden",
  "/abs",
  "-dash",
  "_under",
  "café",
];
/**
 * What only a spawn's JSON can send: an empty label, which the command line refuses as a flag with no value, as it
 * does every flag's, and a label that is no string at all.
 */
const NOT_A_STRING = 7;
const ONLY_JSON_SENDS: readonly JsonValue[] = ["", NOT_A_STRING];
const STATUS_WORK_LINE = /work\s+feature\/staged-checks/u;

setDefaultTimeout(TEST_MS);

let daemon: RosterDaemon | undefined;

function rig(): RosterDaemon {
  if (daemon === undefined) {
    throw new Error("the daemon did not start");
  }
  return daemon;
}

/** `seatd declare` of a seat that sleeps 300 s in `workDir`, with the flags given. */
function declareArgs(seat: string, workDir: string, ...flags: string[]): string[] {
  return ["declare", seat, "--provider", "sleep", "--work-dir", workDir, ...flags, "--", "300"];
}

/** Declares a seat that sleeps in the test's folder, with the flags given. */
function declare(seat: string, ...flags: string[]): Promise<JsonValue> {
  return rig().cli.succeeded(declareArgs(seat, rig().cli.workDir(), ...flags));
}

/** The seat's work label on its list row, or undefined when the row has none. */
async function workOf(seat: string): Promise<JsonValue | undefined> {
  return (await rig().row(seat)).work;
}

/** The `work` that `seatd status --json` answers for the seat. */
async function statusWork(seat: string): Promise<JsonValue | undefined> {
  const status = await rig().cli.succeeded(["status", seat]);
  if (!isJsonObjectValue(status)) {
    return undefined;
  }
  return status.work;
}

/** The fields the daemon itself sends on the seat's list row. */
async function rawFieldsOf(seat: string): Promise<readonly string[]> {
  return Object.keys((await rig().rawRows()).find((row) => row.seat === seat) ?? {});
}

/** Stops the seat, and waits until no row of it is running. */
async function stopped(seat: string): Promise<void> {
  await rig().cli.succeeded(["stop", seat]);
  await until(async () => {
    if (!(await rig().cli.rows()).some((row) => row.seat === seat && row.exited !== true)) {
      return true;
    }
  }, `${seat} to stop`);
}

beforeAll(async () => {
  daemon = await rosterDaemon();
}, SETUP_MS);

afterAll(async () => {
  await daemon?.rig.close();
});

describe("a label given on declare, start and spawn", () => {
  test("declare --work stores the label, and the started seat's list row and status show it", async () => {
    await declare("dw", "--work", "feature/staged-checks");
    await rig().cli.succeeded(["start", "dw"]);
    expect(await workOf("dw")).toBe("feature/staged-checks");
    expect(await statusWork("dw")).toBe("feature/staged-checks");
    const text = await cliOn({ home: rig().rig.home, root: `${rig().rig.home}/state` }).pipe([
      "status",
      "dw",
    ]);
    expect(text.code).toBe(0);
    expect(text.out).toMatch(STATUS_WORK_LINE);
  });

  test("start --work stores the label on the declaration, so a later start without it keeps it", async () => {
    await declare("sw");
    await rig().cli.succeeded(["start", "sw", "--work", "rel-2"]);
    expect(await workOf("sw")).toBe("rel-2");
    await stopped("sw");
    await rig().cli.succeeded(["start", "sw"]);
    expect(await workOf("sw")).toBe("rel-2");
  });

  test("a spawn's JSON takes work, from one character to 64, led by a letter or a digit", async () => {
    for (const [seat, label] of [
      ["pw", "spawned.x_1"],
      ["p1", "a"],
      ["p9", "9lives"],
      ["p64", LONGEST_LABEL],
    ] as const) {
      await rig().cli.spawnSleeper(seat, { work: label });
      expect(await workOf(seat)).toBe(label);
    }
  });
});

describe("leaving the label out keeps it, and --clear-work takes it off", () => {
  test("a re-declare without --work keeps the label, and one with --clear-work removes it", async () => {
    await declare("dk", "--work", "keep/me");
    await declare("dk", "--model", "other-model");
    await rig().cli.succeeded(["start", "dk"]);
    expect(await workOf("dk")).toBe("keep/me");
    await stopped("dk");
    await declare("dk", "--clear-work");
    await rig().cli.succeeded(["start", "dk"]);
    expect(await rawFieldsOf("dk")).not.toContain("work");
    expect(await statusWork("dk")).toBeNull();
  });
});

describe("what is not a label is refused before anything is stored or launched", () => {
  test("declare and spawn refuse each one MALFORMED, and leave no declaration and no seat", async () => {
    for (const [index, label] of NOT_LABELS.entries()) {
      const seat = `bad-${index}`;
      expect(await rig().cli.seatd(declareArgs(seat, "/", `--work=${label}`))).toMatchObject(
        MALFORMED_REFUSAL,
      );
      expect((await rig().cli.seatd(["start", seat])).reply.ok).toBe(false);
    }
    for (const [index, label] of [...NOT_LABELS, ...ONLY_JSON_SENDS].entries()) {
      const request = rig().cli.sleeperRequest(`bad-spawn-${index}`, { work: label });
      expect(await rig().cli.seatd(["spawn"], request)).toMatchObject(MALFORMED_REFUSAL);
    }
    expect((await rig().cli.listed()).filter((seat) => seat.startsWith("bad-"))).toEqual([]);
  });

  test("a malformed label on start or on a re-declare leaves the stored one and launches nothing", async () => {
    await declare("sr", "--work", "ok-label");
    expect(await rig().cli.seatd(["start", "sr", "--work", "Not OK"])).toMatchObject(MALFORMED_REFUSAL);
    expect(await rig().cli.listed()).not.toContain("sr");
    const redeclared = declareArgs("sr", "/", "--model", "other", "--work", "UPPER");
    expect(await rig().cli.seatd(redeclared)).toMatchObject(MALFORMED_REFUSAL);
    await rig().cli.succeeded(["start", "sr"]);
    expect(await workOf("sr")).toBe("ok-label");
  });
});

test("a seat no caller labelled has no label, whatever its name", async () => {
  await rig().cli.spawnSleeper("feature-roster");
  await declare("fix-bug");
  await rig().cli.succeeded(["start", "fix-bug"]);
  for (const seat of ["feature-roster", "fix-bug"]) {
    expect(await rawFieldsOf(seat)).not.toContain("work");
    expect(await statusWork(seat)).toBeNull();
  }
});

test("the label holds for every later launch: restart, resume and recover", async () => {
  await declare("hr", "--work", "held/launches");
  const first = pidOf(await rig().cli.succeeded(["start", "hr"]));
  expect(pidOf(await rig().cli.succeeded(["restart", "hr"]))).not.toBe(first);
  expect(await workOf("hr")).toBe("held/launches");
  await stopped("hr");
  await rig().cli.succeeded(["resume", "hr"]);
  expect(await workOf("hr")).toBe("held/launches");
  await declare("hv", "--work", "held/recover");
  await rig().cli.succeeded(["recover"]);
  expect(await workOf("hv")).toBe("held/recover");
});

describe("a new daemon", () => {
  test("keeps a declaration's label, and the label of each running seat it takes over", async () => {
    await declare("to");
    const started = pidOf(await rig().cli.succeeded(["start", "to", "--work", "taken/over"]));
    const spawned = await rig().cli.spawnSleeper("tp", { work: "spawned/over" });
    await declare("dr", "--work", "after/restart");
    await rig().rig.restart();
    await until(async () => {
      const rows = await rig().cli.rows();
      const isKept = (seat: string, pid: number): boolean =>
        rows.some((row) => row.seat === seat && row.pid === pid && row.exited === false);
      if (isKept("to", started) && isKept("tp", spawned)) {
        return true;
      }
    }, "the new daemon to take both seats over");
    expect(await workOf("to")).toBe("taken/over");
    expect(await workOf("tp")).toBe("spawned/over");
    await rig().cli.succeeded(["start", "dr"]);
    expect(await workOf("dr")).toBe("after/restart");
  });

  test("finds the label in a column of its own, added by a migration of its own", () => {
    const place = SEATD_MIGRATIONS.indexOf(DECLARATION_WORK_MIGRATION_SQL) + 1;
    expect(place).toBeGreaterThan(0);
    const schema = probeSchema(`${rig().rig.home}/state/seatd.db`, "seat_declarations");
    expect(schema.version).toBeGreaterThanOrEqual(place);
    expect(schema.columns).toContain("work_label");
  });
});

describe("the hello and a daemon that does not read labels", () => {
  test("the hello lists work-label after every capability it listed before", () => {
    const { capabilities } = rig().rig.host.hello;
    const after = capabilities.indexOf("screen-state");
    expect(capabilities.slice(after, after + 2)).toEqual(["screen-state", WORK_LABEL_CAPABILITY]);
  });

  test("the client refuses to send a label or its clearing to a daemon whose hello lacks work-label", async () => {
    const capabilities = rig().rig.host.hello.capabilities.filter((name) => name !== WORK_LABEL_CAPABILITY);
    const standIn = await standInDaemon({ capabilities });
    const client = await standIn.client();
    try {
      for (const args of [
        declareArgs("nw", "/", "--work", "no-cap"),
        ["start", "nw", "--work", "no-cap"],
        ["start", "nw", "--clear-work"],
      ]) {
        const run = await standIn.run(["--json", ...args]);
        expect(run.code).toBe(MALFORMED_REFUSAL.exitCode);
        expect(JSON.parse(run.out.trim())).toMatchObject(MALFORMED_REFUSAL.reply);
      }
      const declared = await client.declare({ seat: "nw", provider: "sleep", workDir: "/", work: "no-cap" });
      const cleared = await client.start({ seat: "nw", shouldClearWork: true });
      for (const refused of [declared, cleared]) {
        expect(refused).toMatchObject({ ok: false, error: { kind: "refused", error: "MALFORMED" } });
      }
      const sent: readonly JsonObject[] = standIn.verbs();
      expect(sent.filter((frame) => frame.verb === "declare" || frame.verb === "start")).toEqual([]);
    } finally {
      client.close();
      await standIn.close();
    }
  });
});
