import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_linux-tests";
import { cliOn, envOf, hasEscape, hasSgr, linesOf, type RichWorld, stripEscapes } from "./_rich-cli.ts";
import { bootGroupDaemon, type GroupDaemon } from "./_rich-group-daemon.ts";

/*
 * groupStatus draws what a group's slice uses against its caps, its caps in a table and its seats as a tree by
 * nested group; groupSet shows each cap it changed before and after. The daemon is a private one whose systemd and
 * cgroup edge are the repo's fakes (`_rich-group-daemon.ts`), so no user slice is read or capped.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const GIB = 1_073_741_824;
const CAPS = {
  memoryHigh: 6,
  memoryMax: 8,
  tasksMax: 100,
  cpuQuota: 400,
  cpuWeight: 200,
  tuneHigh: 4,
  freshHigh: 7,
} as const;
/** 5.2G of memory, 12 tasks, a minute and a half of user time and four and a half seconds of system time. */
const TEAM_USE = { memoryBytes: 5_583_457_485, tasks: 12, cpuUserUsec: 90_000_000, cpuSystemUsec: 4_500_000 };
const GHOST = "seatd-spawn-ghost-0000beef.scope";
const EXIT = { ok: 0, usage: 2, refused: 4 } as const;
const GRID = { cols: 200 } as const;
const FIRST_NON_ASCII = 0x80;

let daemon: GroupDaemon;
let cli: Pick<RichWorld, "pipe" | "pty">;
let scopes: { alpha: string; beta: string };

beforeAll(async () => {
  daemon = await bootGroupDaemon();
  cli = cliOn(daemon);
  for (const seat of ["alpha", "beta"]) {
    const spawn = { seat, provider: "sh", workDir: daemon.work, extraArgs: ["-c", "exec cat"] };
    await cli.pipe(["spawn", "--json"], { input: JSON.stringify(spawn) });
  }
  scopes = { alpha: daemon.scopeOf("alpha"), beta: daemon.scopeOf("beta") };
  await daemon.setCaps("team", {
    memoryHigh: CAPS.memoryHigh * GIB,
    memoryMax: CAPS.memoryMax * GIB,
    tasksMax: CAPS.tasksMax,
    cpuQuota: CAPS.cpuQuota,
    cpuWeight: CAPS.cpuWeight,
  });
  daemon.place(scopes.alpha, "team");
  daemon.place(scopes.beta, "team-api");
  daemon.place(GHOST, "team-api");
  daemon.use("team", TEAM_USE);
  await daemon.setCaps("twin-b", { memoryMax: CAPS.memoryMax * GIB });
  for (const twin of ["twin-b", "twin-c"]) {
    daemon.use(twin, TEAM_USE);
  }
  await daemon.setCaps("tune", { memoryHigh: CAPS.tuneHigh * GIB });
});

afterAll(async () => {
  await daemon.close();
});

async function statusOf(group: string): Promise<string[]> {
  const run = await cli.pipe(["groupStatus", group]);
  if (run.code !== EXIT.ok) {
    throw new Error(`groupStatus ${group} exited ${run.code}: ${run.err}`);
  }
  return linesOf(run.out);
}

describe("groupStatus draws what the group uses against its caps", () => {
  test("the group, its slice and whether the slice is active head the view", async () => {
    expect((await statusOf("team"))[0]).toBe("team · app-seatd-team.slice · active");
    expect((await statusOf("idle"))[0]).toBe("idle · app-seatd-idle.slice · inactive");
  });

  test("memory is a bar against memoryMax with memoryHigh marked where it falls, in human sizes", async () => {
    expect((await statusOf("team"))[1]).toBe("  memory  █████████████░░╎░░░░┃  5.2G of 8G max · high 6G");
    expect((await statusOf("twin-b"))[1]).toBe("  memory  █████████████░░░░░░░┃  5.2G of 8G max");
  });

  test("a figure whose cap is not set is shown with no limit drawn", async () => {
    const lines = await statusOf("twin-c");
    expect(lines[1]).toBe("  memory  5.2G  no limit");
    expect(lines[2]).toBe("  tasks   12  no limit");
  });

  test("tasks are a bar against tasksMax, and CPU time is its user and system totals", async () => {
    const lines = await statusOf("team");
    expect(lines[2]).toBe("  tasks   ██░░░░░░░░░░░░░░░░░░┃  12 of 100 max");
    expect(lines[3]).toBe("  cpu     user 1m30s · system 4.5s");
  });

  test("the six caps are a table, none for each cap that is not set", async () => {
    const lines = await statusOf("team");
    const table = lines.slice(lines.indexOf("caps") + 1, lines.indexOf("seats"));
    expect(table).toEqual([
      "  memoryHigh  6G",
      "  memoryMax   8G",
      "  cpuQuota    400%",
      "  tasksMax    100",
      "  cpuWeight   200",
      "  ioWeight    none",
    ]);
    const idle = await statusOf("idle");
    expect(
      idle.slice(idle.indexOf("caps") + 1, idle.indexOf("seats")).every((row) => row.endsWith(" none")),
    ).toBe(true);
  });

  test("the seats are a tree by nested group, with each scope, and a scope no seat runs as another daemon's", async () => {
    const lines = await statusOf("team");
    expect(lines.slice(lines.indexOf("seats") + 1)).toEqual([
      "  team",
      `  ├─ alpha  ${scopes.alpha}`,
      "  └─ team-api",
      `     ├─ beta  ${scopes.beta}`,
      `     └─ another daemon's  ${GHOST}`,
    ]);
  });
});

describe("groupStatus is styled on a terminal and plain in a pipe", () => {
  test("a terminal colors it and shows the same text a pipe prints with no escape codes", async () => {
    const termed = await cli.pty(["groupStatus", "team"], GRID);
    expect(termed.code).toBe(EXIT.ok);
    expect(hasSgr(termed.raw)).toBe(true);
    const piped = await cli.pipe(["groupStatus", "team"]);
    expect(hasEscape(piped.out)).toBe(false);
    expect(stripEscapes(termed.out)).toBe(piped.out);
  });

  test("ASCII is drawn when asked, the figures kept", async () => {
    for (const extra of [envOf("SEATD_ASCII=1"), envOf("LANG=C", "LC_ALL=C")]) {
      const run = await cli.pipe(["groupStatus", "team"], { env: extra });
      expect([...run.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
      expect(linesOf(run.out)[1]).toBe("  memory  #############..:....|  5.2G of 8G max - high 6G");
    }
  });

  test("--json is the reply as it always was, on a pipe and on a colored terminal", async () => {
    const expected = JSON.stringify({
      ok: true,
      command: "groupStatus",
      result: {
        group: "team",
        slice: "app-seatd-team.slice",
        isActive: true,
        memoryBytes: TEAM_USE.memoryBytes,
        cpuUsec: TEAM_USE.cpuUserUsec + TEAM_USE.cpuSystemUsec,
        cpuUserUsec: TEAM_USE.cpuUserUsec,
        cpuSystemUsec: TEAM_USE.cpuSystemUsec,
        tasks: TEAM_USE.tasks,
        caps: {
          memoryHigh: CAPS.memoryHigh * GIB,
          memoryMax: CAPS.memoryMax * GIB,
          cpuQuota: CAPS.cpuQuota,
          tasksMax: CAPS.tasksMax,
          cpuWeight: CAPS.cpuWeight,
          ioWeight: null,
        },
        seats: [
          { seat: "alpha", group: "team", scope: scopes.alpha },
          { seat: "beta", group: "team-api", scope: scopes.beta },
          { group: "team-api", scope: GHOST },
        ],
      },
    });
    expect((await cli.pipe(["groupStatus", "team", "--json"])).out).toBe(`${expected}\n`);
    expect((await cli.pty(["groupStatus", "team", "--json", "--color", "always"])).out).toBe(`${expected}\n`);
  });
});

describe("groupSet shows each cap it changed before and after", () => {
  test("a check mark says what was set where, then each asked cap's amount before and after", async () => {
    const run = await cli.pipe(["groupSet", "tune", "--memory-high", "6G", "--tasks-max", "50"]);
    expect(run.code).toBe(EXIT.ok);
    expect(linesOf(run.out)).toEqual([
      "✓ tune: set 2 caps on app-seatd-tune.slice",
      "  memoryHigh  4G    →  6G",
      "  tasksMax    none  →  50",
    ]);
  });

  test("it is colored on a terminal, plain in a pipe, and its --json is the slice's caps after the call", async () => {
    expect(hasSgr((await cli.pty(["groupSet", "tune", "--cpu-weight", "50"])).raw)).toBe(true);
    expect(hasEscape((await cli.pipe(["groupSet", "tune", "--cpu-weight", "60"])).out)).toBe(false);
    const json = await cli.pipe(["groupSet", "fresh", "--memory-high", "7G", "--json"]);
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      command: "groupSet",
      result: {
        group: "fresh",
        slice: "app-seatd-fresh.slice",
        caps: {
          memoryHigh: CAPS.freshHigh * GIB,
          memoryMax: null,
          cpuQuota: null,
          tasksMax: null,
          cpuWeight: null,
          ioWeight: null,
        },
      },
    });
  });

  test("exit codes do not change: a bad group is refused, a missing one is a usage error", async () => {
    expect((await cli.pipe(["groupStatus", "Bad!"])).code).toBe(EXIT.refused);
    expect((await cli.pipe(["groupStatus"])).code).toBe(EXIT.usage);
    const refused = await cli.pipe(["groupSet", "Bad!", "--memory-high", "1G"]);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.out).toBe("");
    expect(refused.err).toStartWith("✗ seatd groupSet Bad!");
  });
});
