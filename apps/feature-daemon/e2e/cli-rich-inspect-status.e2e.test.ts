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
 * status as a person reads it, a panel colored on a terminal, the same content plain in a pipe, and --json as it
 * was, against a private daemon (`_rich-cli.ts`). seatInfo, seatProcessCheck, doctor, version, whoami and
 * deliveryStatus are in cli-rich-inspect-facts.e2e.test.ts.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, unknown: 3, refused: 4 } as const;
const ESC = "\u001b";
const SGR = { green: `${ESC}[32m`, red: `${ESC}[31m`, bold: `${ESC}[1m` } as const;
const LAST_TEXT_RUNS = 20;
/** A last line too long for any panel here: 200 letters between its two ends. */
const LAST_TEXT = `LASTTEXT ${"abcdefghij".repeat(LAST_TEXT_RUNS)} END`;
const GRID = { narrow: 60, roomy: 200, json: 40 } as const;
const PIPE_COLUMNS = 50;
const SETTLE_MS = 800;
/** A spawned seat's grid, wide enough that its one long line is one screen line. */
const WIDE_SEAT = { cols: 250, rows: 24 } as const;
/** How many wide characters the wide seat prints on its one line. */
const WIDE_RUN = 100;
/** A panel row, or a row under a heading: its label, two spaces or more, and where its value begins. */
const ROW = /^(?<lead>│ | {2})(?<label>[a-z][a-z ]*?) {2,}(?=\S)/u;
const TOP_EDGE = /^╭─ busy · (?<state>[a-z]+) ─+╮$/u;
const BOTTOM_EDGE = /^╰─+╯$/u;
const LAST_BLOCK = /^│ {5}LASTTEXT/u;
/** The fields `status --json` has always carried at its top level, in order. */
const STATUS_WIRE_KEYS =
  "seat process processSource screen screenSource episode episodeSource declaration declarationSource lastAssistant".split(
    " ",
  );

let world: RichWorld;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("busy", "while :; do echo tick; sleep 0.3; done");
  await world.spawnSh("gone", "echo bye; exit 3");
  await world.spawnSh("talker", `printf '%s\\n' '${LAST_TEXT}'; exec sleep 600`, WIDE_SEAT);
  await world.spawnSh("wide", `printf '${"\\347\\225\\214".repeat(WIDE_RUN)}\\n'; exec sleep 600`, WIDE_SEAT);
  await Bun.sleep(SETTLE_MS);
});

afterAll(async () => {
  await world.close();
});

/** The rows of the text as labels and the column each value begins at. */
function rowsOf(text: string): { readonly label: string; readonly valueAt: number }[] {
  return linesOf(stripEscapes(text)).flatMap((line) => {
    const match = ROW.exec(line);
    if (match?.groups?.label === undefined) {
      return [];
    }
    return [{ label: match.groups.label, valueAt: match[0].length }];
  });
}

/** The first line that holds the word, in the plain text. */
function lineWith(text: string, word: string): string {
  return linesOf(stripEscapes(text)).find((line) => line.includes(word)) ?? "";
}

function lastTextBlockLine(text: string): string {
  return linesOf(stripEscapes(text)).find((line) => LAST_BLOCK.test(line)) ?? "";
}

/** Whether every row's value begins at one column. */
function isAligned(text: string): boolean {
  return new Set(rowsOf(text).map((row) => row.valueAt)).size === 1;
}

describe("status is a panel headed by the seat and its activity", () => {
  test("the top edge names the seat and its activity, the rows are aligned and each names its source", async () => {
    const run = await world.pipe(["status", "busy"]);
    expect(run.code).toBe(EXIT.ok);
    const lines = linesOf(run.out);
    const state = TOP_EDGE.exec(lines[0] ?? "")?.groups?.state;
    expect(lineWith(run.out, "activity")).toContain(`activity     ${state}`);
    expect(lines.at(-1)).toMatch(BOTTOM_EDGE);
    const labels = rowsOf(run.out).map((row) => row.label);
    for (const label of [
      "activity",
      "evidence",
      "observation",
      "process",
      "screen",
      "episode",
      "declaration",
    ]) {
      expect(labels).toContain(label);
    }
    expect(isAligned(run.out)).toBe(true);
    expect(lineWith(run.out, "│ process")).toContain("[process]");
    expect(lineWith(run.out, "│ screen")).toContain("[screen]");
    expect(lineWith(run.out, "│ episode")).toContain("[none]");
    expect(lineWith(run.out, "│ declaration")).toContain("[none]");
  });

  test("the last assistant text is an indented block, cut to the panel on a terminal", async () => {
    const piped = await world.pipe(["status", "talker"]);
    // The seat's program printed the text it was given, so the `runs` row above names it too.
    expect(lineWith(piped.out, "LASTTEXT")).toStartWith("│ runs ");
    expect(lastTextBlockLine(piped.out)).toContain("END");
    const termed = await world.pty(["status", "talker"], { cols: GRID.narrow });
    expect(widestCells(termed.out)).toBeLessThanOrEqual(GRID.narrow);
    const cut = lastTextBlockLine(termed.out);
    expect(cut).not.toContain("END");
    expect(cut).toEndWith("… │");
  });

  test("wide characters are cut in cells, so no line is wider than the terminal and every border lines up", async () => {
    const run = await world.pty(["status", "wide"], { cols: GRID.narrow });
    const widths = new Set(linesOf(stripEscapes(run.out)).map((line) => Bun.stringWidth(line)));
    expect([...widths]).toHaveLength(1);
    expect([...widths][0]).toBeLessThanOrEqual(GRID.narrow);
  });
});

describe("status fits the terminal and is colored as the rest of seatd is", () => {
  test("in a pipe the panel is cut only when COLUMNS says how wide", async () => {
    expect(widestCells((await world.pipe(["status", "talker"])).out)).toBeGreaterThan(PIPE_COLUMNS);
    const cut = await world.pipe(["status", "talker"], { env: envOf(`COLUMNS=${PIPE_COLUMNS}`) });
    expect(widestCells(cut.out)).toBeLessThanOrEqual(PIPE_COLUMNS);
  });

  test("a running process is green, an exited seat is red, and the seat's name is emphasized", async () => {
    const busy = await world.pty(["status", "busy"], { cols: GRID.roomy });
    expect(busy.raw).toContain(`${SGR.green}running`);
    expect(busy.raw).toContain(`${SGR.bold}busy`);
    const gone = await world.pty(["status", "gone"], { cols: GRID.roomy });
    expect(gone.raw).toContain(`${SGR.red}dead`);
    expect(gone.raw).toContain(`${SGR.red}exited`);
  });

  test("a pipe prints the same rows with no escape codes", async () => {
    const piped = await world.pipe(["status", "gone"]);
    expect(hasEscape(piped.out)).toBe(false);
    const termed = await world.pty(["status", "gone"], { cols: GRID.roomy });
    expect(hasSgr(termed.raw)).toBe(true);
    expect(rowsOf(termed.out)).toEqual(rowsOf(piped.out));
  });

  test("--json is the wire's object, with the same fields on a pipe and on a colored terminal", async () => {
    const piped = JSON.parse((await world.pipe(["status", "busy", "--json"])).out);
    expect(Object.keys(piped.result).slice(0, STATUS_WIRE_KEYS.length)).toEqual(STATUS_WIRE_KEYS);
    const termed = await world.pty(["status", "busy", "--json", "--color", "always"], { cols: GRID.json });
    expect(hasEscape(termed.out)).toBe(false);
    expect(Object.keys(JSON.parse(termed.out).result)).toEqual(Object.keys(piped.result));
  });

  test("an unknown seat is refused with the exit code it always had", async () => {
    const run = await world.pipe(["status", "nobody"]);
    expect(run.code).toBe(EXIT.unknown);
    expect(run.out).toBe("");
    expect(run.err).toContain("UNKNOWN_SEAT");
  });
});
