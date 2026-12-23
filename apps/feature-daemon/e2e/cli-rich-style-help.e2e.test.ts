import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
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
import { makeFolders, newScratchFolder, removeFolder } from "./_scratch-folder.ts";

/*
 * `seatd help` as a person reads it: the commands grouped by what they do, each with its one-line summary
 * aligned; the options page in its panel; the workspace family drawn as every command is; lines fitted to the
 * terminal; and the same glyphs everywhere, ASCII when asked. Help asks no daemon anything, so the candidate CLI
 * runs against an empty private root (`_rich-cli.ts`). Its colors and refusals are in
 * cli-rich-style-color.e2e.test.ts.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0 } as const;
const HEADINGS = ["Seats", "Inspect", "Messaging", "Keyboard", "Groups and workspaces", "Setup"];
const GRID = { workspace: 40, help: 60, pipe: 50, ascii: 300, unbounded: 1000 } as const;
/** The cells the widest uncut help line takes at least: the declare synopsis on its own page, whole. */
const UNCUT_HELP_CELLS = 150;
/** A summary line's indent, name and gap: where its one line of summary begins. */
const SUMMARY_LEAD = /^ {2}(?<command>\S+) {2,}(?=\S)/u;
const WORD_GAP = /\s+/u;
const SEND_KEYS = /^ {2}send-keys(?: |$)/mu;
const USAGE_SUMMARY = /^ {2}seat-usage +each seat's memory and CPU$/mu;
const HISTORY_SUMMARY = /^ {2}activity-history +each seat's recent activity$/mu;
const FIRST_NON_ASCII = 0x80;

let dir: string;
let world: Pick<RichWorld, "pipe" | "pty">;

beforeAll(async () => {
  dir = await newScratchFolder("rich-cli-help-");
  const root = `${dir}/root`;
  const home = `${dir}/home`;
  await Promise.all([makeFolders([root], "700"), makeFolders([home])]);
  world = cliOn({ home, root });
});

afterAll(async () => {
  await removeFolder(dir);
});

/** The characters past ASCII a run drew, each once. */
function glyphsIn(text: string): string {
  return [...new Set([...stripEscapes(text)].filter((ch) => (ch.codePointAt(0) ?? 0) >= FIRST_NON_ASCII))]
    .sort()
    .join("");
}

describe("seatd help lists the commands", () => {
  test("in order, with plain summaries aligned under their headings", async () => {
    const { code, out: help } = await world.pipe([]);
    expect(code).toBe(EXIT.ok);
    expect(hasEscape(help)).toBe(false);
    for (const args of [["help"], ["--help"], ["-h"]]) {
      const run = await world.pipe(args);
      expect(run.code).toBe(EXIT.ok);
      expect(run.out).toBe(help);
    }
    const all = linesOf(help);
    expect(all.filter((line) => HEADINGS.includes(line))).toEqual(HEADINGS);
    const sections = new Map<string, string>();
    for (const heading of HEADINGS) {
      const first = all.indexOf(heading) + 1;
      const end = all.findIndex((line, index) => index >= first && !line.startsWith("  "));
      const rows = all.slice(first, end);
      const columns = new Set<number>();
      for (const row of rows) {
        const lead = SUMMARY_LEAD.exec(row);
        if (lead?.groups?.command === undefined) {
          throw new Error(`Missing command summary under ${heading}: ${row}`);
        }
        columns.add(lead[0].length);
        sections.set(lead.groups.command, heading);
      }
      expect(columns.size, heading).toBe(1);
    }
    expect(Object.fromEntries(sections)).toMatchObject({
      declare: "Seats",
      start: "Seats",
      stop: "Seats",
      recover: "Seats",
      isolate: "Seats",
      attach: "Seats",
      status: "Inspect",
      list: "Inspect",
      capture: "Inspect",
      wait: "Inspect",
      "seat-usage": "Inspect",
      "activity-history": "Inspect",
      "send-message": "Messaging",
      "send-keys": "Keyboard",
      "group-status": "Groups and workspaces",
      workspace: "Groups and workspaces",
      doctor: "Setup",
    });
    expect(help).toMatch(USAGE_SUMMARY);
    expect(help).toMatch(HISTORY_SUMMARY);
    expect(help).toContain(
      "Binaries: seatd-holder, then seatd-daemon; seat, seatd-attach, seatd-send, seatd-pipe, seatd-workflows.",
    );
  });
});

describe("seatd help options shows the general options", () => {
  test("in a panel, every line of it as wide as the frame", async () => {
    const options = (await world.pipe(["help", "options"])).out;
    const all = linesOf(stripEscapes(options));
    const top = all.findIndex((line) => line.startsWith("╭─ Options for every command"));
    const bottom = all.findIndex((line, index) => index > top && line.startsWith("╰"));
    expect(top).toBeGreaterThan(0);
    const inside = all.slice(top + 1, bottom);
    for (const option of ["--remote", "--json", "--root", "--color", "--help"]) {
      expect(
        inside.some((line) => line.startsWith("│ ") && line.includes(option) && line.endsWith("│")),
      ).toBe(true);
    }
    expect(new Set(all.slice(top, bottom + 1).map((line) => Bun.stringWidth(line))).size).toBe(1);
    const termed = await world.pty(["help", "options"], { cols: GRID.unbounded });
    expect(stripEscapes(termed.out)).toBe(options);
  });

  test("and help <command> shows that command alone, its own words, and the pointer in place of the panel", async () => {
    const run = await world.pipe(["help", "group-status"]);
    expect(run.code).toBe(EXIT.ok);
    const text = stripEscapes(run.out);
    expect(text).toStartWith("usage: seatd group-status <group>\n");
    expect(text).toContain("memory, CPU time, tasks and caps");
    expect(text).toContain("Examples");
    expect(text).toContain("Global options: seatd help options");
    expect(text).not.toContain("Options for every command");
    expect(text).not.toMatch(SEND_KEYS);
    expect((await world.pipe(["help", "groupStatus"])).out).toBe(run.out);
  });
});

describe("seatd help workspace shows the workspace actions as every command's help is shown", () => {
  test("its actions aligned, the options panel, colored on a terminal, and the same from workspace --help", async () => {
    const run = await world.pipe(["help", "workspace"]);
    expect(run.code).toBe(EXIT.ok);
    const lines = linesOf(stripEscapes(run.out));
    expect(lines[0]).toBe("usage: seatd workspace <action> [arguments]");
    const columns = ["show", "pane-split", "layout-restore"].map((action) => {
      const line = lines.find((candidate) => candidate.startsWith(`  ${action} `)) ?? "";
      return line.indexOf("<workspace>");
    });
    expect(new Set(columns).size).toBe(1);
    expect(lines.some((line) => line.startsWith("│ --color") && line.endsWith("│"))).toBe(true);
    expect((await world.pipe(["workspace", "--help"])).out).toBe(run.out);
    const termed = await world.pty(["help", "workspace"], { cols: GRID.workspace });
    expect(hasSgr(termed.raw)).toBe(true);
    expect(widestCells(termed.out)).toBeLessThanOrEqual(GRID.workspace);
    expect(
      widestCells((await world.pty(["workspace", "--help"], { cols: GRID.workspace })).out),
    ).toBeLessThanOrEqual(GRID.workspace);
  });
});

describe("seatd help fits where it is drawn", () => {
  test("wrapping to a narrow terminal and to COLUMNS in a pipe, and cutting nothing in a pipe without it", async () => {
    const termed = await world.pty(["--help"], { cols: GRID.help });
    expect(termed.code).toBe(EXIT.ok);
    expect(hasSgr(termed.raw)).toBe(true);
    expect(widestCells(termed.out)).toBeLessThanOrEqual(GRID.help);
    const piped = await world.pipe(["-h"], { env: envOf(`COLUMNS=${GRID.pipe}`) });
    expect(piped.code).toBe(EXIT.ok);
    expect(widestCells(piped.out)).toBeLessThanOrEqual(GRID.pipe);
    const words = (text: string): string => stripEscapes(text).split(WORD_GAP).join(" ");
    const unbounded = await world.pipe(["help"]);
    expect(unbounded.code).toBe(EXIT.ok);
    expect(words(piped.out)).toBe(words(unbounded.out));
    expect(words(termed.out)).toBe(words(unbounded.out));
    const whole = await world.pipe(["help", "declare"]);
    expect(stripEscapes(whole.out)).toContain("[--env KEY=VALUE]... [-- <extra args...>]");
    expect(widestCells(whole.out)).toBeGreaterThan(UNCUT_HELP_CELLS);
  });

  test("drawing ASCII when asked or in a C locale", async () => {
    for (const env of [envOf("SEATD_ASCII=1"), envOf("LANG=C", "LC_ALL=C")]) {
      const text = (await world.pipe(["help", "options"], { env })).out;
      expect(glyphsIn(text)).toBe("");
      expect(text).toContain("+- Options for every command");
    }
    const asciiTerminal = await world.pty(["help", "options"], {
      env: envOf("SEATD_ASCII=1"),
      cols: GRID.ascii,
    });
    expect(glyphsIn(asciiTerminal.raw)).toBe("");
    expect(hasSgr(asciiTerminal.raw)).toBe(true);
  });
});
