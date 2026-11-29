import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_linux-tests";
import { activityEdge, EXIT_AT_FIRST_WRITE, sweepUntil } from "./_activity-rig.ts";
import { type BootedDaemon, bootDaemon, type DaemonHome, makeHome, unwrap } from "./_harness.ts";
import { cliOn } from "./_rich-cli.ts";
import { standInDaemon } from "./_roster-rig.ts";
import { type RosterWorld, rosterWorld } from "./_roster-world.ts";
import { type CappedDaemon, cappedDaemon } from "./_top-capped.ts";
import { lineOf, press, rowOf, type TopPty, topPty } from "./_top-pty.ts";

/*
 * `seatd top`, the live view, on a pseudo-terminal against isolated daemons: the test root on the sim backend, its
 * process edge the activity rig's fake and its seats in the roster world's git repositories; a daemon whose seats'
 * cgroup files are the test's, under memory caps; and a stand-in that answers only the list. Every sim seat here
 * exits at the first byte written to it, so a seat still running is one the view never typed into.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, usage: 2 } as const;
const SEATS = ["ant", "bee", "cat"] as const;
const KEY = {
  up: "\u001b[A",
  down: "\u001b[B",
  escape: "\u001b",
  interrupt: "\u0003",
  detach: "\u0001d",
} as const;
const POINTER = "▶";
const STRIP = /[●○◐✗?·]{30}/u;
const SPARK = /[▁▂▃▄▅▆▇█]/gu;
const PERCENT = /\d(?:\.\d)?%/u;
const INJECTED = "\u001b]0;top-pwn\u0007";
const GONE = /lost the daemon|not answering/u;
/** The seats are swept to unknown before the tests, and the header counts those apart from working (20701b11). */
const TOTALS = /3 seats: \d working, \d idle, \d waiting, 3 unknown, \d exited/u;
/** A group's memory as `seatd groupStatus` draws it: the bar against its caps, then 192M of its 8G max and 6G high. */
const GROUP_MEMORY = /memory\s+[█░╎┃]+\s+192M of 8G max · high 6G/u;
/** How long each wait may take, in milliseconds. */
const TIMES = { newSeat: 3500, redraws: 3500, comeBack: 15_000 } as const;
/** The header's lines with the sparklines, and how many cells the sparklines gain within the redraws waited for. */
const HEADER_ROWS = 3;
const GAINS = { header: 4, seat: 2 } as const;
/** The shortest interval top takes: the sparklines gain a cell every half second. */
const LEAST_INTERVAL = "0.5";

const edge = activityEdge();
let world: RosterWorld;
let home: DaemonHome;
let daemon: BootedDaemon;
const opened: TopPty[] = [];

function openTop(
  args: readonly string[] = [],
  size?: { readonly cols: number; readonly rows: number },
): TopPty {
  const pty = topPty({ args, root: home.rootDir, home: home.dir, ...size });
  opened.push(pty);
  return pty;
}

const showsSeats = (text: string): boolean => SEATS.every((seat) => text.includes(` ${seat} `));
const selected = (pty: TopPty): string | undefined =>
  SEATS.find((seat) => lineOf(pty, ` ${seat} `).trimStart().startsWith(POINTER));
/** Waits for the pointer to stand on `seat`, failing if it settles anywhere else: a key is drawn once the view takes it. */
const selects = (pty: TopPty, seat: string): Promise<string> =>
  pty.until(`the selection on ${seat}`, () => selected(pty) === seat);

async function seatsRunning(): Promise<readonly string[]> {
  const { seats } = unwrap(await daemon.host.list());
  return seats.filter((row) => !row.hasExited).map((row) => row.seat);
}

beforeAll(async () => {
  world = await rosterWorld();
  home = await makeHome();
  daemon = await bootDaemon(home, { processObserver: edge.observer, scriptFor: () => EXIT_AT_FIRST_WRITE });
  const folders = { ant: world.widgets, bee: world.gadgets, cat: world.widgets };
  for (const seat of SEATS) {
    unwrap(await daemon.host.spawn({ seat, provider: "sh", extraArgs: [], workDir: folders[seat] }));
  }
  await sweepUntil({ on: daemon, seat: "ant" }, "unknown");
});

afterAll(async () => {
  await Promise.all(opened.map((pty) => pty.close()));
  await daemon.stop();
  await home.remove();
  await world.close();
});

describe("the screen it opens and puts back", () => {
  test("it opens on the alternate screen, its header totals the seats, and q puts the terminal back", async () => {
    const pty = openTop();
    const text = await pty.until("the seats", showsSeats);
    expect(pty.isAlternate()).toBe(true);
    expect(text).toMatch(TOTALS);
    await press(pty, "q");
    expect(await pty.ended()).toBe(EXIT.ok);
    expect(pty.isAlternate()).toBe(false);
  });

  test("Ctrl-C ends it as q does, and so does a terminal that closes", async () => {
    const interrupted = openTop();
    await interrupted.until("the seats", showsSeats);
    await press(interrupted, KEY.interrupt);
    expect(await interrupted.ended()).toBe(EXIT.ok);
    expect(interrupted.isAlternate()).toBe(false);
    const closed = openTop();
    await closed.until("the seats", showsSeats);
    closed.closeTerminal();
    expect(await closed.ended()).toBeDefined();
  });

  test("without a terminal, or with --json, it refuses as a bad invocation and points to seatd list", async () => {
    const piped = await cliOn({ home: home.dir, root: home.rootDir }).pipe(["top"]);
    expect(piped.code).toBe(EXIT.usage);
    expect(piped.err).toContain("seatd list");
    const json = openTop(["--json"]);
    expect(await json.ended()).toBe(EXIT.usage);
    expect(json.raw()).toContain("seatd list");
  });

  test("a resize redraws it, and below 60 by 10 cells it asks for more room", async () => {
    const pty = openTop(["--interval", "30"]);
    await pty.until("the seats", showsSeats);
    pty.resize({ cols: 59, rows: 20 });
    await pty.until(
      "a line asking for more room",
      (text) => text.includes("at least 60 by 10") && !showsSeats(text),
    );
    pty.resize({ cols: 120, rows: 9 });
    await pty.until("the line at 120 by 9", (text) => text.includes("it is 120 by 9"));
    pty.resize({ cols: 120, rows: 30 });
    expect(await pty.until("the seats again", showsSeats)).not.toContain("at least 60 by 10");
  });
});

describe("what it shows", () => {
  test("the seats under repository then work, each with its 30-minute strip, and g cycles the grouping", async () => {
    const pty = openTop();
    await pty.until("the seats", showsSeats);
    const [gadgets, develop, bee, widgets, main, ant] = [
      "acme/gadgets",
      "develop",
      " bee ",
      "acme/widgets",
      "main",
      " ant ",
    ].map((needle) => rowOf(pty, needle));
    expect([gadgets, develop, bee, widgets, main, ant]).toEqual(
      [...[gadgets, develop, bee, widgets, main, ant]].toSorted((a = 0, b = 0) => a - b),
    );
    expect(lineOf(pty, " ant ")).toMatch(STRIP);
    await press(pty, "g", "g");
    await pty.until(
      "the seats grouped by work",
      () => rowOf(pty, "develop") < rowOf(pty, "main") && rowOf(pty, "acme/") < 0,
    );
    await press(pty, "g", "g");
    await pty.until("one flat table", () => rowOf(pty, "SEAT") >= 0 && rowOf(pty, "main") < 0);
    await press(pty, "g");
    await pty.until(
      "repository then work again",
      () => rowOf(pty, "acme/gadgets") >= 0 && rowOf(pty, "develop") >= 0,
    );
  });

  test("--by work groups as list --by does, and --interval 1 shows a seat started after the view opened", async () => {
    const pty = openTop(["--by", "work", "--interval", "1"]);
    await pty.until("the seats", showsSeats);
    expect(rowOf(pty, "main")).toBeLessThan(rowOf(pty, " ant "));
    expect(rowOf(pty, "acme/widgets")).toBe(-1);
    unwrap(await daemon.host.spawn({ seat: "dog", provider: "sh", extraArgs: [], workDir: world.widgets }));
    await pty.until("dog, started after it opened", (text) => text.includes(" dog "), { ms: TIMES.newSeat });
    unwrap(await daemon.host.kill("dog"));
  });
});

describe("its keys", () => {
  test("j, k, Down and Up move the selection, s opens its status, / filters and ? lists the keys", async () => {
    const pty = openTop(["--by", "none", "--interval", "30"]);
    await pty.until("the seats", showsSeats);
    await selects(pty, "ant");
    await press(pty, "j");
    await selects(pty, "bee");
    await press(pty, "k", KEY.down, KEY.down);
    await selects(pty, "cat");
    await press(pty, KEY.up);
    await selects(pty, "bee");
    await press(pty, "s");
    await pty.until("bee's status panel", (text) => text.includes("declaration") && text.includes("episode"));
    await press(pty, KEY.escape);
    await pty.until("the seats again", (text) => showsSeats(text) && !text.includes("declaration"));
    await press(pty, "/", "c", "a");
    await pty.until(
      "only cat",
      (text) => text.includes(" cat ") && !text.includes(" ant ") && !text.includes(" bee "),
    );
    await press(pty, KEY.escape, "?");
    await pty.until(
      "the keys",
      (text) => text.includes("attach to the selected seat") && text.includes("quit"),
    );
    await press(pty, KEY.escape, "q");
    expect(await pty.ended()).toBe(EXIT.ok);
    expect(await seatsRunning()).toEqual(expect.arrayContaining([...SEATS]));
  });

  test("Enter attaches read-only to the selected seat, nothing typed reaches it, and detaching comes back", async () => {
    const pty = openTop(["--by", "none", "--interval", "30"]);
    await pty.until("the seats", showsSeats);
    await press(pty, "j", "\r");
    await pty.until("the seat's own screen", (text) => !text.includes("seatd top"));
    await press(pty, "e", "c", "h", "o", "\r");
    await press(pty, KEY.detach);
    const back = await pty.until("the view again", showsSeats);
    expect(pty.isAlternate()).toBe(true);
    expect(back).toContain("detached");
    expect(await seatsRunning()).toEqual(expect.arrayContaining([...SEATS]));
  });
});

describe("what it reads of usage", () => {
  let capped: CappedDaemon;

  beforeAll(async () => {
    capped = await cappedDaemon();
  });

  afterAll(async () => {
    await capped.close();
  });

  function openCapped(args: readonly string[]): TopPty {
    const pty = topPty({ args, root: capped.daemon.root, home: capped.daemon.home });
    opened.push(pty);
    return pty;
  }

  test("each seat shows its memory with a bar against its memoryHigh, and its CPU in percent with a growing sparkline", async () => {
    const stop = capped.burn("tight");
    try {
      const pty = openCapped(["--by", "none", "--interval", LEAST_INTERVAL]);
      await pty.until("tight's CPU", () => PERCENT.test(lineOf(pty, " tight ")));
      expect(lineOf(pty, " tight ")).toContain("96M");
      expect(lineOf(pty, " tight ")).not.toBe(lineOf(pty, " loose ").replace("loose", "tight"));
      const header = (): number => (pty.rows().slice(0, HEADER_ROWS).join("\n").match(SPARK) ?? []).length;
      const tight = (): number => (lineOf(pty, " tight ").match(SPARK) ?? []).length;
      const [headerBefore, tightBefore] = [header(), tight()];
      await pty.until(
        "the sparklines grown",
        () => header() - headerBefore >= GAINS.header && tight() - tightBefore >= GAINS.seat,
        { ms: TIMES.redraws },
      );
    } finally {
      stop();
    }
  });

  test("grouped by group, the group shows its memory against its caps", async () => {
    const pty = openCapped(["--by", "group"]);
    const heading = await pty.until("the team group's figures", () => lineOf(pty, "team").includes("memory"));
    expect(lineOf(pty, "team")).toMatch(GROUP_MEMORY);
    expect(heading).toContain(" tight ");
  });
});

describe("a daemon that reports less", () => {
  test("without seatUsage or activityHistory it shows the seats with no strip, CPU or memory, and escapes their text", async () => {
    const rows = [world.row("cat", { workDir: world.widgets, work: `w${INJECTED}x` })];
    const served = await standInDaemon({ capabilities: [], listResult: { seats: rows }, home: world.home });
    try {
      const pty = topPty({ args: ["--by", "work"], root: served.root, home: world.home });
      opened.push(pty);
      await pty.until("cat", (text) => text.includes(" cat "));
      expect(lineOf(pty, " cat ")).not.toMatch(STRIP);
      expect(lineOf(pty, " cat ")).not.toMatch(PERCENT);
      expect(pty.raw()).not.toContain(INJECTED.slice(0, -1));
      expect(served.verbs().map((frame) => frame.verb)).not.toContain("seatUsage");
    } finally {
      await served.close();
    }
  });

  test("when the daemon stops it says so and keeps the view, and when it comes back the view reconnects", async () => {
    const pty = openTop(["--interval", "1"]);
    await pty.until("the seats", showsSeats);
    await daemon.stop();
    await pty.until("that the daemon is gone", (text) => GONE.test(text));
    daemon = await bootDaemon(home, { processObserver: edge.observer, scriptFor: () => EXIT_AT_FIRST_WRITE });
    unwrap(await daemon.host.spawn({ seat: "late", provider: "sh", extraArgs: [] }));
    const back = await pty.until("late, on the daemon that came back", (text) => text.includes(" late "), {
      ms: TIMES.comeBack,
    });
    expect(pty.isAlternate()).toBe(true);
    expect(back).not.toMatch(GONE);
  });
});
