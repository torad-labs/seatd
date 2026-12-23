import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_linux-tests";
import { SEAT_USAGE_CAPABILITY } from "@seatd/protocol/verb-seat-usage";
import {
  cliOn,
  envOf,
  hasEscape,
  hasSgr,
  linesOf,
  type RichWorld,
  stripEscapes,
  widestCells,
} from "./_rich-cli.ts";
import {
  bootGroupDaemon,
  EXITS_AT_FIRST_TURN,
  type GroupDaemon,
  type ScopeFiles,
} from "./_rich-group-daemon.ts";
import { standInDaemon } from "./_roster-rig.ts";

/*
 * `seatd seatUsage [<seat>...]` answers what each seat's own scope uses, read from the scope's cgroup files. The
 * daemon is a private one built in this process whose cgroup edge is a folder of the test's: the real scope reader
 * reads each seat's scope there, found from the leader's `/proc/<pid>/cgroup` laid beside it, so no user scope is
 * read and the figures are the ones the test laid.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const MIB = 1_048_576;
const GIB = 1_073_741_824;
const EXIT = { ok: 0, unknown: 3, refused: 4 } as const;
const POLL_MS = 100;
const POLLS = 100;
/** The cells a bar's track takes (style/meter.policy.ts). */
const TRACK_CELLS = 20;
/** Each size the test lays, in the unit its name says. */
const SIZES = { seatHighGib: 4, seatMaxGib: 6, alphaMib: 96, betaMib: 1536, betaHighGib: 2 } as const;
const SEAT_HIGH: number = SIZES.seatHighGib * GIB;
const SEAT_MAX: number = SIZES.seatMaxGib * GIB;
/** A seat in no group, well under its memoryHigh. */
const ALPHA = {
  memoryBytes: SIZES.alphaMib * MIB,
  tasks: 3,
  cpuUserUsec: 4_100_000,
  cpuSystemUsec: 400_000,
  memoryHigh: SEAT_HIGH,
  memoryMax: SEAT_MAX,
} as const;
/** A seat in a group, three quarters of the way to a memoryHigh of its own, with no memoryMax. */
const BETA = {
  group: "team",
  memoryBytes: SIZES.betaMib * MIB,
  tasks: 1,
  cpuUserUsec: 90_000_000,
  cpuSystemUsec: 4_500_000,
  memoryHigh: SIZES.betaHighGib * GIB,
} as const;
const USAGE_HEAD = /^SEAT\s+MEMORY\s+CPU\s+TASKS$/u;
const ENDS_IN_THREE_TASKS = /\b3$/u;

let daemon: GroupDaemon;
let cli: Pick<RichWorld, "pipe" | "pty">;
let host: SeatdClient;
/** Each seat's leader, by seat. */
const pids = new Map<string, number>();
/** What each seat's scope files hold, by seat. */
const laid = new Map<string, ScopeFiles>();

function byText(first: string, second: string): number {
  return first.localeCompare(second);
}

/** Spawns a sim seat as `seatd spawn` does, in the group when one is named. */
async function spawnSeat(
  seat: string,
  options: { readonly group?: string; readonly script?: string } = {},
): Promise<number> {
  const extraArgs = ["-c", options.script ?? "exec cat"];
  const request = { seat, provider: "sh", workDir: daemon.work, extraArgs, group: options.group };
  const run = await cli.pipe(["spawn", "--json"], { input: JSON.stringify(request) });
  const reply = JSON.parse(run.out);
  if (reply.ok !== true) {
    throw new Error(`spawn ${seat} failed: ${run.out} ${run.err}`);
  }
  pids.set(seat, reply.result.pid);
  return reply.result.pid;
}

function laidFor(seat: string): ScopeFiles {
  const files = laid.get(seat);
  if (files === undefined) {
    throw new Error(`no scope files were laid for ${seat}`);
  }
  return files;
}

async function layFor(seat: string, files: Omit<ScopeFiles, "scope" | "pid">): Promise<void> {
  const scope: ScopeFiles = { ...files, scope: daemon.scopeOf(seat), pid: pids.get(seat) ?? 0 };
  laid.set(seat, scope);
  await daemon.layScope(scope);
}

async function hostClient(): Promise<SeatdClient> {
  const token = (await Bun.file(`${daemon.root}/host.token`).text()).trim();
  const opened = await createSeatdClient({ socketPath: `${daemon.root}/seatd.sock`, token });
  if (!opened.ok) {
    throw new Error(`the host client did not connect: ${JSON.stringify(opened.error)}`);
  }
  return opened.value;
}

async function hasExited(seat: string): Promise<boolean> {
  const listed = JSON.parse((await cli.pipe(["list", "--json"])).out);
  // The wire names it `exited`; the row is read as the record it is.
  return listed.result.seats.some((row: Record<string, unknown>) => row.seat === seat && row.exited === true);
}

beforeAll(async () => {
  daemon = await bootGroupDaemon();
  cli = cliOn(daemon);
  host = await hostClient();
  await spawnSeat("alpha");
  await spawnSeat("beta", { group: BETA.group });
  await spawnSeat("gamma");
  await spawnSeat("gone", { script: EXITS_AT_FIRST_TURN });
  await layFor("alpha", ALPHA);
  await layFor("beta", BETA);
  // Typing plays the sim seat's first turn, at which it exits.
  await cli.pipe(["type", "gone", "x"]);
  for (let poll = 0; poll < POLLS && !(await hasExited("gone")); poll += 1) {
    await Bun.sleep(POLL_MS);
  }
});

afterAll(async () => {
  host.close();
  await daemon.close();
});

async function usageJson(...seats: string[]): Promise<{ readonly seats: Record<string, unknown>[] }> {
  const run = await cli.pipe(["seatUsage", ...seats, "--json"]);
  const reply = JSON.parse(run.out);
  if (run.code !== EXIT.ok || reply.ok !== true) {
    throw new Error(`seatUsage ${seats.join(" ")} failed (${run.code}): ${run.out} ${run.err}`);
  }
  return reply.result;
}

function entryOf(
  result: { readonly seats: Record<string, unknown>[] },
  seat: string,
): Record<string, unknown> {
  const entry = result.seats.find((candidate) => candidate.seat === seat);
  if (entry === undefined) {
    throw new Error(`no entry for ${seat}: ${JSON.stringify(result)}`);
  }
  return entry;
}

describe("seatUsage answers each seat's own scope", () => {
  test("each named seat keeps its own figures or reason, even beside a leader pointing at another seat's scope", async () => {
    const delta = await spawnSeat("delta");
    await daemon.layScope({ ...laidFor("alpha"), pid: delta });
    const all = await usageJson();
    expect(all.seats.map((entry) => String(entry.seat)).toSorted(byText)).toEqual(
      [...pids.keys()].toSorted(byText),
    );
    const alpha = entryOf(all, "alpha");
    expect(alpha).toEqual({
      seat: "alpha",
      scope: daemon.scopeOf("alpha"),
      memoryBytes: ALPHA.memoryBytes,
      cpuUsec: ALPHA.cpuUserUsec + ALPHA.cpuSystemUsec,
      cpuUserUsec: ALPHA.cpuUserUsec,
      cpuSystemUsec: ALPHA.cpuSystemUsec,
      tasks: ALPHA.tasks,
      memoryHigh: SEAT_HIGH,
      memoryMax: SEAT_MAX,
    });
    const beta = entryOf(all, "beta");
    expect(beta).toMatchObject({
      scope: daemon.scopeOf("beta"),
      memoryBytes: BETA.memoryBytes,
      tasks: BETA.tasks,
      memoryHigh: BETA.memoryHigh,
      memoryMax: null,
    });
    const gamma = entryOf(all, "gamma");
    const gone = entryOf(all, "gone");
    expect(gamma).toEqual({ seat: "gamma", reason: expect.stringContaining("cannot be read") });
    expect(gone).toEqual({ seat: "gone", reason: expect.stringContaining("exited") });
    const outside = entryOf(all, "delta");
    expect(outside).toEqual({
      seat: "delta",
      reason: expect.stringContaining("outside its authoritative seat scope"),
    });
    expect((await usageJson("beta", "delta", "gamma", "gone", "alpha")).seats).toEqual([
      beta,
      outside,
      gamma,
      gone,
      alpha,
    ]);
  });

  test("a named seat the daemon does not know exits 3, as an unknown seat", async () => {
    const run = await cli.pipe(["seatUsage", "alpha", "nobody", "--json"]);
    expect(run.code).toBe(EXIT.unknown);
    expect(JSON.parse(run.out).error).toBe("UNKNOWN_SEAT");
  });
});

describe("who may read seatUsage", () => {
  test("a seat's token reads another seat's use", async () => {
    const caller = await host.spawn({
      seat: "caller",
      provider: "sh",
      workDir: daemon.work,
      extraArgs: ["-c", "cat"],
    });
    if (!caller.ok) {
      throw new Error(`spawn caller failed: ${JSON.stringify(caller.error)}`);
    }
    const run = await cli.pipe(["seatUsage", "alpha", "--json"], {
      env: envOf(`SEATD_SEAT_TOKEN=${caller.value.token}`),
    });
    expect(run.code).toBe(EXIT.ok);
    expect(JSON.parse(run.out).result.seats[0].memoryBytes).toBe(ALPHA.memoryBytes);
  });

  test("an attach token is refused, even for its own seat", async () => {
    const minted = await host.mintAttachToken("alpha");
    if (!minted.ok) {
      throw new Error(`attach_token_mint failed: ${JSON.stringify(minted.error)}`);
    }
    const run = await cli.pipe(["seatUsage", "alpha", "--json"], {
      env: envOf(`SEATD_SEAT_TOKEN=${minted.value.token}`),
    });
    expect(run.code).toBe(EXIT.refused);
    expect(JSON.parse(run.out).error).toBe("PRINCIPAL_DENIED");
  });

  test("the client sends nothing to a daemon whose hello lacks seat-usage, and the command fails", async () => {
    const { capabilities } = host.hello;
    expect(capabilities).toContain(SEAT_USAGE_CAPABILITY);
    const standIn = await standInDaemon({
      capabilities: capabilities.filter((name) => name !== SEAT_USAGE_CAPABILITY),
    });
    try {
      const run = await standIn.run(["seatUsage", "--json"]);
      expect(run.code).toBe(EXIT.refused);
      expect(run.out).toContain(SEAT_USAGE_CAPABILITY);
      expect(standIn.verbs()).toEqual([]);
    } finally {
      await standIn.close();
    }
  });
});

describe("seatUsage as a person reads it", () => {
  test("the styled table keeps the plain pipe's memory bars, CPU, tasks and reasons in request order", async () => {
    const args = ["seatUsage", "beta", "alpha", "gamma"];
    const run = await cli.pipe(args);
    expect(run.code).toBe(EXIT.ok);
    expect(hasEscape(run.out)).toBe(false);
    const lines = linesOf(run.out);
    expect(lines[0]).toMatch(USAGE_HEAD);
    const alpha = lines.find((line) => line.startsWith("alpha")) ?? "";
    expect(alpha).toContain("96M of 4G high · max 6G");
    expect(alpha).toContain("4.5s user 4.1s · system 0.4s");
    expect(alpha).toMatch(ENDS_IN_THREE_TASKS);
    const beta = lines.find((line) => line.startsWith("beta")) ?? "";
    expect(beta).toContain("1.5G of 2G high");
    expect(alpha).not.toContain("█");
    expect(beta.split("█").length - 1).toBe((BETA.memoryBytes / BETA.memoryHigh) * TRACK_CELLS);
    expect(lines.find((line) => line.startsWith("gamma"))).toContain("cannot be read");
    expect(lines.slice(1).map((line) => line.split(" ")[0])).toEqual(["beta", "alpha", "gamma"]);
    const terminal = await cli.pty(args, { cols: widestCells(run.out) });
    expect(terminal.code).toBe(EXIT.ok);
    expect(hasSgr(terminal.out)).toBe(true);
    expect(stripEscapes(terminal.out)).toBe(run.out);
  });
});
