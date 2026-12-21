import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { cliOn, envOf, hasSgr, linesOf, type RichWorld, stripEscapes, widestCells } from "./_rich-cli.ts";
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
const SUMMARY_LEAD = /^ {2}\S+ +/u;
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

/** The line of `seatd help` that lists a command: its name first, after the indent. */
function synopsisOf(help: string, command: string): string | undefined {
  return linesOf(stripEscapes(help)).find(
    (line) => line === `  ${command}` || line.startsWith(`  ${command} `),
  );
}

/** The characters past ASCII a run drew, each once. */
function glyphsIn(text: string): string {
  return [...new Set([...stripEscapes(text)].filter((ch) => (ch.codePointAt(0) ?? 0) >= FIRST_NON_ASCII))]
    .sort()
    .join("");
}

/** Whether `seatd help` lists the command between the heading and the next one. */
function isUnder(help: string, heading: string, command: string): boolean {
  const all = linesOf(stripEscapes(help));
  const start = all.indexOf(heading);
  const [next] = HEADINGS.map((other) => all.indexOf(other))
    .filter((index) => index > start)
    .sort((a, b) => a - b);
  const line = all.indexOf(synopsisOf(help, command) ?? "");
  return start >= 0 && line > start && line < (next ?? all.length);
}

describe("seatd help lists the commands", () => {
  test("under a heading for what each does, in order", async () => {
    const help = (await world.pipe(["help"])).out;
    const all = linesOf(stripEscapes(help));
    const at = HEADINGS.map((heading) => all.indexOf(heading));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const command of ["declare", "start", "stop", "recover", "isolate"]) {
      expect(isUnder(help, "Seats", command)).toBe(true);
    }
    for (const [heading, command] of [
      ["Inspect", "status"],
      ["Messaging", "send-message"],
      ["Keyboard", "send-keys"],
      ["Groups and workspaces", "group-status"],
      ["Groups and workspaces", "workspace"],
      ["Setup", "doctor"],
    ] as const) {
      expect(isUnder(help, heading, command)).toBe(true);
    }
  });

  test("with their one-line summaries aligned under each heading", async () => {
    const help = (await world.pipe(["help"])).out;
    const summaryColumn = (command: string): number =>
      SUMMARY_LEAD.exec(synopsisOf(help, command) ?? "")?.[0].length ?? -1;
    expect(new Set(["status", "list", "capture", "wait"].map(summaryColumn)).size).toBe(1);
    expect(new Set(["declare", "start", "attach"].map(summaryColumn)).size).toBe(1);
  });

  test("and a bare seatd, --help and -h print that same summary and exit 0", async () => {
    const help = await world.pipe(["help"]);
    for (const args of [[], ["--help"], ["-h"]]) {
      const run = await world.pipe(args);
      expect(run.code).toBe(EXIT.ok);
      expect(run.out).toBe(help.out);
    }
  });
});

describe("seatd help options shows the general options", () => {
  test("in a panel, every line of it as wide as the frame", async () => {
    const all = linesOf(stripEscapes((await world.pipe(["help", "options"])).out));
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
    expect(synopsisOf(text, "send-keys")).toBeUndefined();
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
    expect(widestCells((await world.pty(["help"], { cols: GRID.help })).out)).toBeLessThanOrEqual(GRID.help);
    expect(
      widestCells((await world.pipe(["help"], { env: envOf(`COLUMNS=${GRID.pipe}`) })).out),
    ).toBeLessThanOrEqual(GRID.pipe);
    const whole = await world.pipe(["help", "declare"]);
    expect(stripEscapes(whole.out)).toContain("[--env KEY=VALUE]... [-- <extra args...>]");
    expect(widestCells(whole.out)).toBeGreaterThan(UNCUT_HELP_CELLS);
    expect(stripEscapes((await world.pipe(["help"])).out)).toContain(
      "Binaries: seatd-holder, then seatd-daemon; seat, seatd-attach, seatd-send, seatd-pipe, seatd-workflows.",
    );
  });

  test("drawing the same glyphs on a terminal and in a pipe, and ASCII when asked or in a C locale", async () => {
    const piped = glyphsIn((await world.pipe(["help", "options"])).out);
    expect(piped).toContain("╭");
    expect(glyphsIn((await world.pty(["help", "options"], { cols: GRID.unbounded })).out)).toBe(piped);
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
