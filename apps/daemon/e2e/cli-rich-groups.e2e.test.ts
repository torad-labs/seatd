import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_linux-tests";
import { envOf } from "../../cli/src/style/_env-of.ts";
import { cliOn, hasEscape, hasSgr, linesOf, type RichWorld } from "./_rich-cli.ts";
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
  test("the active slice's meters, caps and nested scopes match in a pipe and on a terminal", async () => {
    const lines = await statusOf("team");
    expect(lines).toEqual([
      "team · app-seatd-team.slice · active",
      "  memory  █████████████░░╎░░░░┃  5.2G of 8G max · high 6G",
      "  tasks   ██░░░░░░░░░░░░░░░░░░┃  12 of 100 max",
      "  cpu     user 1m30s · system 4.5s",
      "caps",
      "  memoryHigh  6G",
      "  memoryMax   8G",
      "  cpuQuota    400%",
      "  tasksMax    100",
      "  cpuWeight   200",
      "  ioWeight    none",
      "seats",
      "  team",
      `  ├─ alpha  ${scopes.alpha}`,
      "  └─ team-api",
      `     ├─ beta  ${scopes.beta}`,
      `     └─ another daemon's  ${GHOST}`,
    ]);
    const termed = await cli.pty(["groupStatus", "team"], GRID);
    expect(termed.code).toBe(EXIT.ok);
    expect(hasSgr(termed.raw)).toBe(true);
    expect(Bun.stripANSI(termed.out)).toBe(`${lines.join("\n")}\n`);
    const ascii = await cli.pipe(["groupStatus", "team"], { env: envOf("SEATD_ASCII=1") });
    expect(ascii.code).toBe(EXIT.ok);
    expect([...ascii.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
    expect(linesOf(ascii.out)[1]).toBe("  memory  #############..:....|  5.2G of 8G max - high 6G");
    const localized = await cli.pipe(["groupStatus", "team"], { env: envOf("LANG=C", "LC_ALL=C") });
    expect(localized.out).toBe(ascii.out);
  });

  test("an inactive slice has no caps or seats", async () => {
    const idle = await statusOf("idle");
    expect(idle[0]).toBe("idle · app-seatd-idle.slice · inactive");
    expect(idle.slice(idle.indexOf("caps"))).toEqual([
      "caps",
      "  memoryHigh  none",
      "  memoryMax   none",
      "  cpuQuota    none",
      "  tasksMax    none",
      "  cpuWeight   none",
      "  ioWeight    none",
      "seats",
      "  none",
    ]);
  });
});

describe("groupStatus without a soft limit", () => {
  test("the same use draws a bar without a high marker for a hard cap and no bar without a limit", async () => {
    expect((await statusOf("twin-b"))[1]).toBe("  memory  █████████████░░░░░░░┃  5.2G of 8G max");
    const lines = await statusOf("twin-c");
    expect(lines[1]).toBe("  memory  5.2G  no limit");
    expect(lines[2]).toBe("  tasks   12  no limit");
  });
});

describe("groupStatus is styled on a terminal and plain in a pipe", () => {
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
  test("a cap change shows the old and new values and a later reset returns null in JSON", async () => {
    const run = await cli.pipe(["groupSet", "tune", "--memory-high", "6G", "--tasks-max", "50"]);
    expect(run.code).toBe(EXIT.ok);
    expect(linesOf(run.out)).toEqual([
      "✓ tune: set 2 caps on app-seatd-tune.slice",
      "  memoryHigh  4G    →  6G",
      "  tasksMax    none  →  50",
    ]);
    expect(hasEscape(run.out)).toBe(false);
    const changed = await cli.pty(["groupSet", "tune", "--cpu-weight", "50"]);
    expect(changed.code).toBe(EXIT.ok);
    expect(hasSgr(changed.raw)).toBe(true);
    expect(Bun.stripANSI(changed.out)).toContain("cpuWeight  none  →  50");
    const json = await cli.pipe([
      "groupSet",
      "tune",
      "--memory-high",
      "7G",
      "--tasks-max",
      "none",
      "--cpu-weight",
      "none",
      "--json",
    ]);
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      command: "groupSet",
      result: {
        group: "tune",
        slice: "app-seatd-tune.slice",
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
    const missing = await cli.pipe(["groupStatus"]);
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.err).toContain("missing <group>");
    const invalid = await cli.pipe(["groupStatus", "Bad!"]);
    expect(invalid.code).toBe(EXIT.refused);
    expect(invalid.err).toContain("Bad!");
    const refused = await cli.pipe(["groupSet", "Bad!", "--memory-high", "1G"]);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.out).toBe("");
    expect(refused.err).toStartWith("✗ seatd groupSet Bad!");
  });
});
