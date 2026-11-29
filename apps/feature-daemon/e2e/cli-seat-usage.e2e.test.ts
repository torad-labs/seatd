import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_linux-tests";
import { SEAT_USAGE_CAPABILITY } from "@seatd/protocol/verb-seat-usage";
import { cliOn, envOf, hasEscape, hasSgr, linesOf, type RichWorld, stripEscapes } from "./_rich-cli.ts";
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
const HELP_LINE = /^ {2}seat-usage +each seat's memory and CPU$/mu;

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
  test("a seat in no group answers its scope's memory, CPU time, tasks and memory caps", async () => {
    expect(entryOf(await usageJson(), "alpha")).toEqual({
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
  });

  test("a seat in a group answers from its own scope inside the group's slice, and a cap it lacks is null", async () => {
    const beta = entryOf(await usageJson("beta"), "beta");
    expect(beta.memoryBytes).toBe(BETA.memoryBytes);
    expect(beta.tasks).toBe(BETA.tasks);
    expect(beta.memoryHigh).toBe(BETA.memoryHigh);
    expect(beta.memoryMax).toBeNull();
  });

  test("with no names it answers every seat it lists, and with names only those, in their order", async () => {
    const answered = (await usageJson()).seats.map((entry) => String(entry.seat));
    expect(answered.toSorted(byText)).toEqual([...pids.keys()].toSorted(byText));
    expect((await usageJson("beta", "alpha")).seats.map((entry) => entry.seat)).toEqual(["beta", "alpha"]);
  });
});

describe("seatUsage answers a reason where a seat's own scope gives no figures", () => {
  test("a seat whose cgroup cannot be read, and one that has exited, answer a reason in place of figures", async () => {
    const result = await usageJson("gamma", "gone", "alpha");
    expect(Object.keys(entryOf(result, "gamma")).toSorted(byText)).toEqual(["reason", "seat"]);
    expect(String(entryOf(result, "gamma").reason)).toContain("cannot be read");
    expect(String(entryOf(result, "gone").reason)).toContain("exited");
    expect(entryOf(result, "alpha").memoryBytes).toBe(ALPHA.memoryBytes);
  });

  test("a leader whose cgroup names another scope reads as a reason, never as that scope's figures", async () => {
    const delta = await spawnSeat("delta");
    await daemon.layScope({ ...laidFor("alpha"), pid: delta });
    const entry = entryOf(await usageJson("delta"), "delta");
    expect(entry.memoryBytes).toBeUndefined();
    expect(String(entry.reason)).toContain("outside its authoritative seat scope");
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
  test("in a pipe it prints a plain table: a line per seat, memory against memoryHigh, CPU time and tasks", async () => {
    const run = await cli.pipe(["seatUsage", "alpha", "beta", "gamma"]);
    expect(run.code).toBe(EXIT.ok);
    expect(hasEscape(run.out)).toBe(false);
    const lines = linesOf(run.out);
    expect(lines[0]).toMatch(USAGE_HEAD);
    const alpha = lines.find((line) => line.startsWith("alpha")) ?? "";
    expect(alpha).toContain("96M of 4G high · max 6G");
    expect(alpha).toContain("4.5s user 4.1s · system 0.4s");
    expect(alpha).toMatch(ENDS_IN_THREE_TASKS);
    expect(lines.find((line) => line.startsWith("beta"))).toContain("1.5G of 2G high");
    expect(lines.find((line) => line.startsWith("gamma"))).toContain("cannot be read");
  });

  test("the bar fills as far as memory reaches toward memoryHigh", async () => {
    const lines = linesOf((await cli.pipe(["seatUsage", "alpha", "beta"])).out);
    const filled = (seat: string): number =>
      [...(lines.find((line) => line.startsWith(seat)) ?? "")].filter((glyph) => glyph === "█").length;
    expect(filled("alpha")).toBe(0);
    expect(filled("beta")).toBe((BETA.memoryBytes / BETA.memoryHigh) * TRACK_CELLS);
  });

  test("on a terminal the table is styled", async () => {
    const run = await cli.pty(["seatUsage"]);
    expect(run.code).toBe(EXIT.ok);
    expect(hasSgr(run.out)).toBe(true);
    for (const seat of ["alpha", "beta", "gamma"]) {
      expect(stripEscapes(run.out)).toContain(seat);
    }
  });

  test("help lists it among the commands that inspect", async () => {
    const run = await cli.pipe(["help"]);
    expect(run.out).toMatch(HELP_LINE);
  });
});
