import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import {
  ACTIVITY_HISTORY_CAPABILITY,
  type ActivityChange,
  type SeatActivityHistory,
} from "@seatd/protocol/verb-activity-history";
import { activityEdge, EXIT_AT_FIRST_WRITE, recordOf, SWEEP_MS, sweepUntil } from "./_activity-rig.ts";
import { type BootedDaemon, bootDaemon, type DaemonHome, makeHome, unwrap } from "./_harness.ts";
import { cliOn, envOf, hasEscape, hasSgr, linesOf, type RichWorld, stripEscapes } from "./_rich-cli.ts";
import { standInDaemon } from "./_roster-rig.ts";

/*
 * `seatd activityHistory [<seat>...] [--since <minutes>]` reads the daemon's record of each change of the activity
 * `status` reports. The daemon is the test root, built in this process on the manual clock, its seats the sim
 * backend's, its process edge the activity rig's fake, so each sweep records what the test made each seat.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const MINUTE_MS = 60_000;
/** How long before the real time now the record begins, so the strip a person reads, drawn at that time, holds it. */
const PAST_MINUTES = 30;
/** Moving the clock this far on leaves every change before the last five minutes. */
const LATER_MINUTES = 10;
const START_MS: number = Date.now() - PAST_MINUTES * MINUTE_MS;
const EXIT = { ok: 0, usage: 2, unknown: 3, refused: 4 } as const;
const ROLE = "watcher";
const CHANGE_LINE = /\d+:\d+:?\d* .*? (?<state>working|unknown|dead) +/u;

const edge = activityEdge();
let home: DaemonHome;
let daemon: BootedDaemon;
let cli: Pick<RichWorld, "pipe" | "pty">;
/** Each seat's pid and token, by seat. */
const seats = new Map<string, { readonly pid: number; readonly token: string }>();
/** Flip's changes as each sweep recorded them, in order. */
const flipChanges: ActivityChange[] = [];

function seatOf(name: string): { readonly pid: number; readonly token: string } {
  const seat = seats.get(name);
  if (seat === undefined) {
    throw new Error(`no seat ${name} was spawned`);
  }
  return seat;
}

async function spawnOn(host: SeatdClient, name: string): Promise<void> {
  const spawned = unwrap(await host.spawn({ seat: name, provider: "sh", extraArgs: [] }));
  seats.set(name, { pid: spawned.pid, token: spawned.token });
}

function changeOf(seat: string, state: string): Promise<ActivityChange> {
  return sweepUntil({ on: daemon, seat }, state);
}

async function historyJson(...args: string[]): Promise<{ readonly seats: readonly SeatActivityHistory[] }> {
  const run = await cli.pipe(["activityHistory", ...args, "--json"]);
  const reply = JSON.parse(run.out);
  if (run.code !== EXIT.ok || reply.ok !== true) {
    throw new Error(`activityHistory ${args.join(" ")} failed (${run.code}): ${run.out} ${run.err}`);
  }
  return reply.result;
}

beforeAll(async () => {
  home = await makeHome();
  daemon = await bootDaemon(home, {
    clockStartMs: START_MS,
    processObserver: edge.observer,
    roles: [ROLE],
    scriptFor: () => EXIT_AT_FIRST_WRITE,
  });
  cli = cliOn({ home: home.dir, root: home.rootDir });
  await spawnOn(daemon.host, "flip");
  await spawnOn(daemon.host, "quiet");
  // flip runs, sleeps, runs again and exits, one sweep apart; quiet sleeps throughout.
  edge.busy(seatOf("flip").pid);
  flipChanges.push(await changeOf("flip", "working"));
  edge.asleep(seatOf("flip").pid);
  flipChanges.push(await changeOf("flip", "unknown"));
  edge.busy(seatOf("flip").pid);
  flipChanges.push(await changeOf("flip", "working"));
  unwrap(await daemon.host.write({ seat: "flip", bytes: "x" }));
  flipChanges.push(await changeOf("flip", "dead"));
});

afterAll(async () => {
  await daemon.stop();
  await home.remove();
});

describe("the daemon records each change of the activity status reports", () => {
  test("sweeps record transitions only; status appends a change immediately to just the seat it reads", async () => {
    const all = (await historyJson()).seats.toSorted((a, b) => a.seat.localeCompare(b.seat));
    expect(all.map((history) => history.seat)).toEqual(["flip", "quiet"]);
    const [flip, quiet] = all;
    const role = await daemon.root.readRoleToken(ROLE);
    const ordered = await cli.pipe(["activityHistory", "quiet", "flip", "--json"], {
      env: envOf(`SEATD_SEAT_TOKEN=${role}`),
    });
    expect(ordered.code).toBe(EXIT.ok);
    expect(JSON.parse(ordered.out).result.seats).toEqual(all.toReversed());
    expect(quiet?.changes.map((change) => change.state)).toEqual(["unknown"]);
    expect(flip?.changes).toEqual(flipChanges);
    expect(flipChanges.map((change) => change.state)).toEqual(["working", "unknown", "working", "dead"]);
    const times = flipChanges.map((change) => change.at);
    expect(times.every((at, index) => index === 0 || at - (times[index - 1] ?? 0) === SWEEP_MS)).toBe(true);
    expect(flip?.since).toBe(flipChanges[0]?.at);
    expect(flip?.since).toBeGreaterThanOrEqual(START_MS);

    edge.busy(seatOf("quiet").pid);
    const asked = daemon.root.clock.now();
    expect(unwrap(await daemon.host.status("quiet")).activity?.evidence?.state).toBe("working");
    expect((await recordOf(daemon.host, "quiet")).changes).toEqual([
      ...(quiet?.changes ?? []),
      { state: "working", at: asked },
    ]);
    expect((await recordOf(daemon.host, "flip")).changes).toEqual(flipChanges);
    edge.asleep(seatOf("quiet").pid);
    await changeOf("quiet", "unknown");
  });
});

describe("which seats it answers", () => {
  test("a bad --since takes precedence over an unknown seat; a valid window names the missing seat", async () => {
    const args = ["activityHistory", "flip", "nobody", "--since"];
    const invalid = await cli.pipe([...args, "soon"]);
    expect(invalid.code).toBe(EXIT.usage);
    expect(invalid.out).toBe("");
    expect(invalid.err).toContain("--since takes a positive number of minutes");
    const run = await cli.pipe([...args, "5", "--json"]);
    expect(run.code).toBe(EXIT.unknown);
    expect(JSON.parse(run.out)).toMatchObject({
      ok: false,
      error: "UNKNOWN_SEAT",
      reason: expect.stringContaining("nobody"),
    });
  });

  test("an attach token reads its own seat's record, and is refused another's, a list and every seat", async () => {
    const minted = unwrap(await daemon.host.mintAttachToken("quiet"));
    const env = envOf(`SEATD_SEAT_TOKEN=${minted.token}`);
    const own = await cli.pipe(["activityHistory", "quiet", "--json"], { env });
    expect(own.code).toBe(EXIT.ok);
    expect(JSON.parse(own.out).result.seats[0].seat).toBe("quiet");
    for (const args of [["flip"], ["quiet", "flip"], []]) {
      const run = await cli.pipe(["activityHistory", ...args, "--json"], { env });
      expect(run.code).toBe(EXIT.refused);
      expect(JSON.parse(run.out).error).toBe("PRINCIPAL_DENIED");
    }
  });

  test("the client sends nothing to a daemon whose hello lacks activity-history, and the command fails", async () => {
    const { capabilities } = daemon.host.hello;
    expect(capabilities).toContain(ACTIVITY_HISTORY_CAPABILITY);
    const standIn = await standInDaemon({
      capabilities: capabilities.filter((name) => name !== ACTIVITY_HISTORY_CAPABILITY),
    });
    try {
      const run = await standIn.run(["activityHistory", "--json"]);
      expect(run.code).toBe(EXIT.refused);
      expect(run.out).toContain(ACTIVITY_HISTORY_CAPABILITY);
      expect(standIn.verbs()).toEqual([]);
    } finally {
      await standIn.close();
    }
  });
});

describe("activityHistory as a person reads it", () => {
  test("a seat can read another seat's timeline, plain in a pipe and styled on a terminal", async () => {
    const env = envOf(`SEATD_SEAT_TOKEN=${seatOf("quiet").token}`);
    const run = await cli.pipe(["activityHistory", "flip"], { env });
    expect(run.code).toBe(EXIT.ok);
    expect(hasEscape(run.out)).toBe(false);
    const lines = linesOf(run.out);
    expect(lines[0]).toStartWith("flip  record began");
    expect(lines[1]).toEndWith("now");
    expect(lines[2]).toContain("✗");
    const statesOf = (text: string): string[] =>
      linesOf(stripEscapes(text)).flatMap((line) => CHANGE_LINE.exec(line)?.groups?.state ?? []);
    const expected = flipChanges.map(({ state }) => state);
    expect(statesOf(run.out)).toEqual(expected);
    const terminal = await cli.pty(["activityHistory", "flip", "quiet"], { env });
    expect(terminal.code).toBe(EXIT.ok);
    expect(hasSgr(terminal.out)).toBe(true);
    const [flip, quiet] = stripEscapes(terminal.out).split("quiet  record began");
    expect(statesOf(flip ?? "")).toEqual(expected);
    expect(quiet).toContain("unknown");
  });
});

describe("over the last minutes", () => {
  test("--since keeps the changes of the minutes asked, and holds the one in force when they began", async () => {
    daemon.root.clock.advance(LATER_MINUTES * MINUTE_MS);
    const [recent] = (await historyJson("flip", "--since", "5")).seats;
    expect(recent?.changes).toEqual([]);
    expect(recent?.held).toEqual(flipChanges.at(-1) ?? null);
    const [hour] = (await historyJson("flip", "--since", "60")).seats;
    expect(hour?.held).toBeNull();
    expect(hour?.changes).toEqual(flipChanges);
  });
});

describe("the bound on each seat's record", () => {
  test("a daemon whose bound is lowered keeps only that many changes, dropping the oldest first", async () => {
    const boundHome = await makeHome();
    const bounded = await bootDaemon(boundHome, {
      clockStartMs: START_MS,
      processObserver: edge.observer,
      activityHistoryEntries: 2,
      scriptFor: () => EXIT_AT_FIRST_WRITE,
    });
    try {
      const { pid } = unwrap(await bounded.host.spawn({ seat: "brief", provider: "sh", extraArgs: [] }));
      const target = { on: bounded, seat: "brief" };
      edge.busy(pid);
      await sweepUntil(target, "working");
      edge.asleep(pid);
      const asleep = await sweepUntil(target, "unknown");
      edge.busy(pid);
      const awake = await sweepUntil(target, "working");
      expect((await recordOf(bounded.host, "brief")).changes).toEqual([asleep, awake]);
    } finally {
      await bounded.stop();
      await boundHome.remove();
    }
  });
});
