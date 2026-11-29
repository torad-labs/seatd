import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { ACTIVITY_HISTORY_CAPABILITY } from "@seatd/protocol/verb-activity-history";
import { activityEdge, EXIT_AT_FIRST_WRITE, passMinutes, sweepUntil } from "./_activity-rig.ts";
import { type BootedDaemon, bootDaemon, type DaemonHome, makeHome, unwrap } from "./_harness.ts";
import { cliOn, hasEscape, linesOf, type RichWorld, stripEscapes } from "./_rich-cli.ts";
import { standInDaemon } from "./_roster-rig.ts";
import { pathsOf, type RosterWorld, rosterWorld } from "./_roster-world.ts";

/*
 * `seatd list` keeps seat-roster's tree, styles it on a terminal, and carries on each seat line a strip of its last
 * 30 minutes of activity from one activityHistory call. The daemon is the test root on the manual clock, its seats
 * the sim backend's in the roster world's git repositories, its process edge the activity rig's fake. Its record
 * begins 25 minutes before the real time now, which the strip is drawn at: ant worked ten minutes, slept five and
 * exited; bee slept throughout.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const MINUTE_MS = 60_000;
const MINUTES = { past: 25, working: 10, asleep: 5 } as const;
const STRIP_CELLS = 30;
const START_MS: number = Date.now() - MINUTES.past * MINUTE_MS;
const COLS = 200;
const EXIT = { ok: 0, unreachable: 4 } as const;
const ESC = "\u001b";
const SGR = { heading: "1;36", dim: "2", good: "32", bad: "31" } as const;
/** A seat line after its rails: its glyph, its name, and its cells two spaces apart. */
const RAILS = /^[│├└─ ]*/u;
const CELL_GAP = / {2,}/u;
const SPACES = /\s+/u;
const ANT_STRIP = /^·+●+\?+✗+$/u;
const BEE_STRIP = /^·+\?+$/u;
const FLAT_HEAD = /^SEAT +REPO +WORK +ACTIVITY +STATE +PID +EPISODE +RECENT$/u;
/** The SGR sequence a run of text opens with, and its parameters. */
const SGR_OPEN = new RegExp(`^${ESC}\\[(?<params>[0-9;]*)m`, "u");

const edge = activityEdge();
let world: RosterWorld;
let home: DaemonHome;
let daemon: BootedDaemon;
let cli: Pick<RichWorld, "pipe" | "pty">;
const pids = new Map<string, number>();

async function spawnIn(seat: string, workDir: string): Promise<number> {
  const { pid } = unwrap(await daemon.host.spawn({ seat, provider: "sh", extraArgs: [], workDir }));
  pids.set(seat, pid);
  return pid;
}

/** The seat's line of a printed list, its escapes left in. */
function lineOf(text: string, seat: string): string {
  const line = text.split("\n").find((row) => stripEscapes(row).split(SPACES).includes(seat));
  if (line === undefined) {
    throw new Error(`no line for ${seat} in ${text}`);
  }
  return line;
}

/** A seat line's cells after its rails: its glyph and name, then each cell two spaces apart. */
function cellsOf(text: string, seat: string): readonly string[] {
  const line = stripEscapes(lineOf(text, seat)).trimEnd();
  return line.slice(RAILS.exec(line)?.[0].length ?? 0).split(CELL_GAP);
}

/** The SGR parameters `text` is drawn in, the first time it is drawn in `raw`, or undefined where it is plain. */
function sgrOf(raw: string, text: string): string | undefined {
  const at = raw.indexOf(text);
  const open = raw.lastIndexOf(`${ESC}[`, at);
  if (at < 0 || open < 0) {
    return undefined;
  }
  const params = SGR_OPEN.exec(raw.slice(open, at))?.groups?.params;
  if (params === "0") {
    return undefined;
  }
  return params;
}

beforeAll(async () => {
  world = await rosterWorld();
  home = await makeHome();
  daemon = await bootDaemon(home, {
    clockStartMs: START_MS,
    processObserver: edge.observer,
    scriptFor: () => EXIT_AT_FIRST_WRITE,
  });
  cli = cliOn({ home: home.dir, root: home.rootDir });
  const ant = { on: daemon, seat: "ant" };
  edge.busy(await spawnIn("ant", world.widgets));
  await spawnIn("bee", world.gadgets);
  await sweepUntil(ant, "working");
  await passMinutes(ant, MINUTES.working);
  edge.asleep(pids.get("ant") ?? 0);
  await sweepUntil(ant, "unknown");
  await passMinutes(ant, MINUTES.asleep);
  unwrap(await daemon.host.write({ seat: "ant", bytes: "x" }));
  await sweepUntil(ant, "dead");
});

afterAll(async () => {
  await daemon.stop();
  await home.remove();
  await world.close();
});

describe("seatd list with each seat's recent activity", () => {
  test("keeps the tree under repository and work, each seat line with its strip of the last 30 minutes", async () => {
    const run = await cli.pipe(["list"]);
    expect(run.code).toBe(EXIT.ok);
    expect(pathsOf(run.out)).toEqual({ ant: ["acme/widgets", "main"], bee: ["acme/gadgets", "develop"] });
    const [, antStrip = ""] = cellsOf(run.out, "ant");
    const [, beeStrip = ""] = cellsOf(run.out, "bee");
    expect(Bun.stringWidth(antStrip)).toBe(STRIP_CELLS);
    expect(antStrip).toMatch(ANT_STRIP);
    expect(beeStrip).toMatch(BEE_STRIP);
  });

  test("in a pipe it has no escape codes, and grouped by nothing the strip is the table's last column", async () => {
    const run = await cli.pipe(["list", "--by", "none"]);
    expect(run.code).toBe(EXIT.ok);
    expect(hasEscape(run.out)).toBe(false);
    expect(linesOf(run.out)[0]).toMatch(FLAT_HEAD);
    expect(cellsOf(run.out, "ant").at(-1)).toMatch(ANT_STRIP);
  });

  test("on a terminal, group headings are bold, the activity and the state in their colors, and pids dim", async () => {
    const run = await cli.pty(["list"], { cols: COLS });
    expect(run.code).toBe(EXIT.ok);
    expect(sgrOf(run.raw, "acme/widgets")).toBe(SGR.heading);
    const ant = lineOf(run.raw, "ant");
    expect(sgrOf(ant, ` pid ${pids.get("ant")}`.trim())).toBe(SGR.dim);
    expect(sgrOf(ant, "dead")).toBe(SGR.bad);
    expect(sgrOf(ant, "exited")).toBe(SGR.bad);
    expect(sgrOf(ant, "✗✗")).toBe(SGR.bad);
    expect(sgrOf(lineOf(run.raw, "bee"), "running")).toBe(SGR.good);
    expect(stripEscapes(run.out)).toBe((await cli.pipe(["list"])).out);
  });
});

describe("how list reads the daemon", () => {
  test("it reads every seat's history in one call beside the list, and a failed read leaves the list without strips", async () => {
    const rows = [world.row("cat", { workDir: world.widgets }), world.row("dog", { workDir: world.gadgets })];
    const served = await standInDaemon({
      capabilities: [ACTIVITY_HISTORY_CAPABILITY],
      listResult: { seats: rows },
      home: world.home,
    });
    try {
      const run = await served.run(["list"]);
      expect(run.code).toBe(EXIT.ok);
      expect(run.err).toBe("");
      expect(served.verbs().map((frame) => frame.verb)).toEqual(["list", "activityHistory"]);
      expect(cellsOf(run.out, "cat")[1]).toBe("idle");
    } finally {
      await served.close();
    }
  });

  test("a daemon without activity history is sent no such call, and its list has no strip and no error", async () => {
    const rows = [world.row("cat", { workDir: world.widgets })];
    const served = await standInDaemon({ capabilities: [], listResult: { seats: rows }, home: world.home });
    try {
      const run = await served.run(["list"]);
      expect([run.code, run.err]).toEqual([EXIT.ok, ""]);
      expect(served.verbs().map((frame) => frame.verb)).toEqual(["list"]);
      const [, activity, state] = cellsOf(run.out, "cat");
      expect([activity, state]).toEqual(["idle", "running"]);
    } finally {
      await served.close();
    }
  });

  test("--json prints the list reply alone, and reads no history", async () => {
    const served = await standInDaemon({
      capabilities: [ACTIVITY_HISTORY_CAPABILITY],
      listResult: { seats: [world.row("cat", {})] },
    });
    try {
      const run = await served.run(["list", "--json"]);
      expect(run.code).toBe(EXIT.ok);
      expect(JSON.parse(run.out).result.seats[0].seat).toBe("cat");
      expect(served.verbs().map((frame) => frame.verb)).toEqual(["list"]);
    } finally {
      await served.close();
    }
  });

  test("a daemon that cannot be reached exits 4, as before", async () => {
    const nowhere = await makeHome();
    try {
      expect((await cliOn({ home: nowhere.dir, root: nowhere.rootDir }).pipe(["list"])).code).toBe(
        EXIT.unreachable,
      );
    } finally {
      await nowhere.remove();
    }
  });
});
