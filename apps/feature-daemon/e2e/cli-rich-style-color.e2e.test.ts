import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { envOf, hasEscape, hasSgr, linesOf, type RichWorld, richWorld, stripEscapes } from "./_rich-cli.ts";

/*
 * `seatd` styles what a person reads on a terminal and stays plain in a pipe: color by the terminal, NO_COLOR,
 * TERM and --color; refusals that say their code and exit code; and the seat's own screen untouched. The
 * candidate CLI runs against a private daemon (`_rich-cli.ts`). How help is grouped, drawn and fitted is in
 * cli-rich-style-help.e2e.test.ts.
 */

const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

const EXIT = { ok: 0, usage: 2, unknown: 3, refused: 4 } as const;
const ESC = "\u001b";
const BEL = "\u0007";
/** A clipboard write, as a hostile seat name would carry one. */
const CLIPBOARD_WRITE = `${ESC}]52;c;${btoa("evil")}${BEL}`;
const GRID = { narrow: 20, wide: 200, json: 40 } as const;
/** The fewest commands the `help --json` index can hold while covering the spec table. */
const FEWEST_INDEX_COMMANDS = 40;
const SETTLE_MS = 500;

let world: RichWorld;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("alpha", "printf 'plain \\033[1;31mred\\033[0m\\n'; exec cat");
  await Bun.sleep(SETTLE_MS);
});

afterAll(async () => {
  await world.close();
});

describe("color is decided by the stream and the switches", () => {
  test("help is colored on a terminal and plain in a pipe", async () => {
    expect(hasSgr((await world.pty(["help"])).raw)).toBe(true);
    const piped = await world.pipe(["help"]);
    expect(piped.code).toBe(EXIT.ok);
    expect(hasEscape(piped.out)).toBe(false);
  });

  test("NO_COLOR set and not empty, and TERM=dumb, turn color off on a terminal; an empty NO_COLOR does not", async () => {
    expect(hasEscape((await world.pty(["help"], { env: envOf("NO_COLOR=1") })).raw)).toBe(false);
    expect(hasEscape((await world.pty(["help"], { env: envOf("TERM=dumb") })).raw)).toBe(false);
    expect(hasSgr((await world.pty(["help"], { env: envOf("NO_COLOR=") })).raw)).toBe(true);
  });

  test("--color never, always and auto decide wherever the option stands", async () => {
    expect(hasEscape((await world.pty(["--color", "never", "help"])).raw)).toBe(false);
    expect(hasSgr((await world.pipe(["help", "--color", "always"])).out)).toBe(true);
    expect(hasSgr((await world.pipe(["--color=always", "help"], { env: envOf("NO_COLOR=1") })).out)).toBe(
      true,
    );
    expect(hasSgr((await world.pty(["--color", "auto", "help"])).raw)).toBe(true);
    expect(hasEscape((await world.pipe(["help", "--color", "auto"])).out)).toBe(false);
  });

  test("--color takes only auto, always or never", async () => {
    const run = await world.pipe(["whoami", "--color", "sometimes"]);
    expect(run.code).toBe(EXIT.usage);
    expect(run.err).toContain("--color needs auto, always or never");
  });

  test("--json carries no color, on a terminal with --color always too", async () => {
    for (const args of [["whoami"], ["version"], ["status", "alpha"]]) {
      const piped = await world.pipe([...args, "--json"]);
      const termed = await world.pty([...args, "--json", "--color", "always"], { cols: GRID.json });
      expect(hasEscape(termed.raw)).toBe(false);
      expect(Object.keys(JSON.parse(termed.out))).toEqual(Object.keys(JSON.parse(piped.out)));
    }
    const help = await world.pty(["help", "--json", "--color", "always"], { cols: GRID.wide });
    expect(hasEscape(help.raw)).toBe(false);
    const envelope: unknown = JSON.parse(help.out);
    expect(envelope).toMatchObject({ ok: true, command: "help" });
    expect(help.out.split('"internalName"').length - 1).toBeGreaterThan(FEWEST_INDEX_COMMANDS);
  });
});

describe("a refusal", () => {
  test("prints a cross on stderr with the command, its reason, its code and the exit code it ends with", async () => {
    const run = await world.pty(["status", "nosuch"]);
    expect(run.code).toBe(EXIT.unknown);
    const [first = "", second = ""] = linesOf(stripEscapes(run.err));
    expect(first).toStartWith("✗ seatd status nosuch: unknown seat: ");
    expect(second).toBe(`  UNKNOWN_SEAT · exit ${EXIT.unknown}`);
  });

  test("keeps every exit code it had", async () => {
    for (const [args, code] of [
      [["status", "nosuch"], EXIT.unknown],
      [["status"], EXIT.usage],
      [["whoami", "--root", `${world.dir}/nowhere`], EXIT.refused],
      [["help", "status"], EXIT.ok],
    ] as const) {
      expect((await world.pipe([...args])).code).toBe(code);
      expect((await world.pty([...args])).code).toBe(code);
    }
  });

  test("escapes what the line names, so a seat name cannot write the terminal's clipboard", async () => {
    const run = await world.pty(["status", `bad${CLIPBOARD_WRITE}`, "--color", "always"], {
      isErrOnTerminal: true,
    });
    expect(run.code).toBe(EXIT.unknown);
    expect(run.raw).not.toContain(`${ESC}]`);
    expect(run.raw).not.toContain(BEL);
    expect(stripEscapes(run.raw)).toContain(`bad\\u001b]52;c;${btoa("evil")}\\u0007`);
  });
});

describe("the seat's own terminal is printed as it is", () => {
  test("readScreen and capture print the same bytes in every mode", async () => {
    const frame = `${(await world.json(["readScreen", "alpha"])).frame}\n`;
    const text = `${(await world.json(["capture", "alpha"])).text}\n`;
    for (const [args, expected] of [
      [["readScreen", "alpha"], frame],
      [["capture", "alpha"], text],
    ] as const) {
      for (const run of [
        await world.pipe([...args]),
        await world.pipe([...args, "--color", "always"]),
        await world.pipe([...args], { env: envOf("COLUMNS=10", "SEATD_ASCII=1") }),
        await world.pty([...args], { cols: GRID.narrow }),
        await world.pty([...args, "--color", "always"], { cols: GRID.wide }),
      ]) {
        expect(run.code).toBe(EXIT.ok);
        expect(run.out).toBe(expected);
      }
    }
  });
});
