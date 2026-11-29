import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import {
  envOf,
  hasEscape,
  hasSgr,
  linesOf,
  type RichWorld,
  richWorld,
  stripEscapes,
  widestCells,
} from "./_rich-cli.ts";

/*
 * The workspace commands as a person reads them: list with each window and its panes, show with each window's
 * split layout drawn as boxes scaled to the width, the id table after it, a check or a cross for every other
 * action, and --json and the exit codes as they were, against a private daemon (`_rich-cli.ts`).
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, refused: 4 } as const;
const BUSY = "while :; do echo tick; sleep 0.3; done";
const SHORT_ID = 8;
/** The diagram's row each line of a pane's box is on: its id, its seat, the seat's activity. */
const PANE_ROW = { id: 1, seat: 2, activity: 3 } as const;
const WORKING_POLLS = 50;
const POLL_MS = 200;
const WIDTH = { columns: 100, terminal: 120, fallback: 80, narrow: 60, tight: 40, wide: 200 } as const;
/** A window name long enough that its id line is wider than any width these tests draw at. */
const LONG_WINDOW = "a-rather-long-window-name-for-the-test-that-runs-past-the-edge";
const FIRST_NON_ASCII = 0x80;
const BOX = /[┌┐└┘├┤┬┴┼│─]/u;
const SPLIT_ON_TOP = /^┌─+┬ (?<id>[0-9a-f]{8}) ─+┐$/u;
const BOTTOM_EDGE = /^└─+┘$/u;

let world: RichWorld;
let ids: { workspace: string; left: string; right: string; down: string; split: string };

async function workspace(args: readonly string[]): Promise<Record<string, unknown>> {
  const run = await world.pipe(["workspace", ...args, "--json"]);
  if (run.code !== EXIT.ok) {
    throw new Error(`workspace ${args.join(" ")} failed (${run.code}): ${run.out} ${run.err}`);
  }
  return JSON.parse(run.out).result.workspace;
}

/** The seat's activity, once it reads as working. */
async function untilWorking(seat: string): Promise<void> {
  for (let poll = 0; poll < WORKING_POLLS; poll += 1) {
    const status = JSON.parse(JSON.stringify(await world.json(["status", seat])));
    if (status.activity?.state === "working") {
      return;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`${seat} never read as working`);
}

beforeAll(async () => {
  world = await richWorld();
  for (const seat of ["left", "right", "down", "spare"]) {
    await world.spawnSh(seat, BUSY);
  }
  let shown = JSON.parse(JSON.stringify(await workspace(["create", "main", "left", "--window", "code"])));
  const left = String(shown.windows[0].root.id);
  shown = JSON.parse(
    JSON.stringify(
      await workspace(["pane-split", "main", left, "right", "--axis", "horizontal", "--ratio", "0.6"]),
    ),
  );
  const split = shown.windows[0].root;
  shown = JSON.parse(JSON.stringify(await workspace(["window-new", "main", "logs", "down"])));
  await workspace(["layout-save", "main", "two"]);
  ids = {
    workspace: shown.id,
    left,
    right: split.second.id,
    down: shown.windows[1].root.id,
    split: split.id,
  };
  await Promise.all(["left", "right", "down"].map(untilWorking));
});

afterAll(async () => {
  await world.close();
});

/** The lines of the diagram: those drawn with box borders. */
function boxLines(text: string): string[] {
  return linesOf(stripEscapes(text)).filter((line) => BOX.test(line));
}

describe("workspace list", () => {
  test("shows each workspace, then each of its windows with how many panes it has", async () => {
    const run = await world.pipe(["workspace", "list"]);
    expect(run.code).toBe(EXIT.ok);
    expect(linesOf(run.out)).toEqual([
      `main (${ids.workspace}) · revision 4`,
      "  code  2 panes",
      "  logs  1 pane",
    ]);
  });
});

describe("workspace show draws each window as boxes", () => {
  test("the panes share their borders and the split's id sits where its divider meets the top", async () => {
    const lines = boxLines((await world.pipe(["workspace", "show", "main"])).out);
    expect(SPLIT_ON_TOP.exec(lines[0] ?? "")?.groups?.id).toBe(ids.split.slice(0, SHORT_ID));
    expect(lines.at(-1)).toMatch(BOTTOM_EDGE);
    const bottoms = lines.filter((line) => line.startsWith("└"));
    expect(bottoms[0]).toContain("┴");
  });

  test("each pane's box shows its pane id, its seat and that seat's activity", async () => {
    const lines = boxLines((await world.pipe(["workspace", "show", "main"])).out);
    const cells = (row: number): string[] =>
      (lines[row] ?? "")
        .split("│")
        .map((cell) => cell.trim())
        .filter((cell) => cell !== "");
    expect(cells(PANE_ROW.id)).toEqual([ids.left.slice(0, SHORT_ID), ids.right.slice(0, SHORT_ID)]);
    expect(cells(PANE_ROW.seat)).toEqual(["left", "right"]);
    expect(cells(PANE_ROW.activity)).toEqual(["working", "working"]);
  });

  test("the diagram fills COLUMNS in a pipe, 80 without it, and the terminal's width on one", async () => {
    const columns = await world.pipe(["workspace", "show", "main"], {
      env: envOf(`COLUMNS=${WIDTH.columns}`),
    });
    expect(new Set(boxLines(columns.out).map((line) => Bun.stringWidth(line)))).toEqual(
      new Set([WIDTH.columns]),
    );
    const fallback = await world.pipe(["workspace", "show", "main"]);
    expect(new Set(boxLines(fallback.out).map((line) => Bun.stringWidth(line)))).toEqual(
      new Set([WIDTH.fallback]),
    );
    const termed = await world.pty(["workspace", "show", "main"], { cols: WIDTH.terminal });
    expect(widestCells(termed.out)).toBe(WIDTH.terminal);
  });

  test("the diagram is followed by the id table and the saved layouts", async () => {
    const lines = linesOf(
      (await world.pipe(["workspace", "show", "main"], { env: envOf(`COLUMNS=${WIDTH.columns}`) })).out,
    );
    const afterDiagram = lines.slice(lines.findLastIndex((line) => BOX.test(line)) + 1);
    expect(afterDiagram[0]).toBe("ids");
    expect(afterDiagram).toContain(`    pane ${ids.left}: left`);
    expect(afterDiagram).toContain(`    split ${ids.split}: horizontal 0.6`);
    expect(afterDiagram.at(-1)).toBe("  layouts: two");
  });
});

describe("workspace show fits where it is drawn", () => {
  test("every line fits the terminal, and COLUMNS in a pipe, a long one cut with an ellipsis", async () => {
    await workspace(["create", "long", "left", "--window", LONG_WINDOW]);
    const termed = await world.pty(["workspace", "show", "long"], { cols: WIDTH.narrow });
    expect(widestCells(termed.out)).toBeLessThanOrEqual(WIDTH.narrow);
    const cut = linesOf(stripEscapes(termed.out)).find((line) =>
      line.startsWith(`  window ${LONG_WINDOW.slice(0, SHORT_ID)}`),
    );
    expect(cut).toEndWith("…");
    const piped = await world.pipe(["workspace", "show", "long"], { env: envOf(`COLUMNS=${WIDTH.tight}`) });
    expect(widestCells(piped.out)).toBeLessThanOrEqual(WIDTH.tight);
    expect(widestCells((await world.pipe(["workspace", "show", "long"])).out)).toBeGreaterThan(
      WIDTH.fallback,
    );
    await workspace(["delete", "long"]);
  });

  test("it is plain in a pipe, colored on a terminal, and ASCII when asked", async () => {
    expect(hasEscape((await world.pipe(["workspace", "show", "main"])).out)).toBe(false);
    expect(hasSgr((await world.pty(["workspace", "show", "main"], { cols: WIDTH.terminal })).raw)).toBe(true);
    expect(hasSgr((await world.pty(["workspace", "list"])).raw)).toBe(true);
    const ascii = await world.pipe(["workspace", "show", "main"], { env: envOf("SEATD_ASCII=1") });
    expect([...ascii.out].every((ch) => (ch.codePointAt(0) ?? 0) < FIRST_NON_ASCII)).toBe(true);
    expect(ascii.out).toContain(ids.left);
  });
});

describe("the other workspace actions end with a check or a cross", () => {
  test("each action that changes a workspace says what it did, and the revision it is at now", async () => {
    const steps: readonly (readonly [readonly string[], string])[] = [
      [
        ["create", "scratch", "spare", "--window", "one"],
        "✓ created workspace scratch with window one on spare",
      ],
      [["window-new", "scratch", "two", "spare"], "✓ opened window two in scratch on spare"],
      [["window-rename", "scratch", "two", "second"], "✓ renamed window two of scratch to second"],
      [["layout-save", "scratch", "saved"], "✓ saved layout saved of scratch"],
      [["window-close", "scratch", "second"], "✓ closed window second of scratch; its programs keep running"],
      [["layout-restore", "scratch", "saved"], "✓ restored layout saved of scratch"],
    ];
    for (const [args, line] of steps) {
      const run = await world.pipe(["workspace", ...args]);
      expect(run.code).toBe(EXIT.ok);
      expect(linesOf(run.out)[0]).toBe(line);
      expect(linesOf(run.out)[1]).toStartWith("  revision  ");
    }
    expect(linesOf((await world.pipe(["workspace", "delete", "scratch"])).out)).toEqual([
      "✓ deleted workspace scratch; its programs keep running",
    ]);
  });

  test("a refused action is a cross on standard error with the exit code it always had", async () => {
    const run = await world.pipe(["workspace", "window-close", "main", "no-such-window"]);
    expect(run.code).toBe(EXIT.refused);
    expect(run.out).toBe("");
    expect(linesOf(run.err)[0]).toStartWith("✗ seatd workspace window-close main: ");
    expect((await world.pipe(["workspace", "show", "nosuch"])).code).toBe(EXIT.refused);
  });

  test("--json is the reply's one line, the same on a colored terminal as in a pipe", async () => {
    for (const args of [
      ["workspace", "list"],
      ["workspace", "show", "main"],
    ]) {
      const piped = await world.pipe([...args, "--json"]);
      const termed = await world.pty([...args, "--json", "--color", "always"], { cols: WIDTH.wide });
      expect(termed.out).toBe(piped.out);
      expect(Object.keys(JSON.parse(piped.out))).toEqual(["ok", "command", "action", "result"]);
    }
  });
});
