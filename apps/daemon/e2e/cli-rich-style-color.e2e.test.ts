import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { envOf } from "../../cli/src/style/_env-of.ts";
import { hasEscape, hasSgr, linesOf, type RichWorld, richWorld } from "./_rich-cli.ts";
import { untilScreenShows } from "./_rich-screen.ts";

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
const GRID = { narrow: 20, wide: 200 } as const;
/** The fewest commands the `help --json` index can hold while covering the spec table. */
const FEWEST_INDEX_COMMANDS = 40;

let world: RichWorld;

beforeAll(async () => {
  world = await richWorld();
  await world.spawnSh("alpha", "printf 'plain \\033[1;31mred\\033[0m\\n'; exec cat");
  await untilScreenShows(world, { seat: "alpha", text: "red" });
});

afterAll(async () => {
  await world.close();
});

describe("color is decided by the stream and the switches", () => {
  test("auto honors the environment; explicit choices override it without changing help or its exit code", async () => {
    const args = ["help", "status"];
    const pipe = await world.pipe([...args, "--color", "auto"]);
    expect(pipe.code).toBe(EXIT.ok);
    expect(hasEscape(pipe.out)).toBe(false);
    const plain = await world.pty(["--color", "never", ...args], { cols: GRID.wide });
    expect(plain.code).toBe(EXIT.ok);
    expect(hasEscape(plain.raw)).toBe(false);
    expect(plain.out).toBe(pipe.out);
    expect((await world.pty(args, { cols: GRID.wide, env: envOf("NO_COLOR=1") })).out).toBe(pipe.out);
    expect((await world.pty(args, { cols: GRID.wide, env: envOf("TERM=dumb") })).out).toBe(pipe.out);
    const auto = await world.pty(["--color", "auto", ...args], { cols: GRID.wide, env: envOf("NO_COLOR=") });
    expect(hasSgr(auto.raw)).toBe(true);
    expect(Bun.stripANSI(auto.out)).toBe(pipe.out);
    const forced = await world.pipe([...args, "--color", "always"]);
    expect(hasSgr(forced.out)).toBe(true);
    expect((await world.pipe(["--color=always", ...args], { env: envOf("NO_COLOR=1") })).out).toBe(
      forced.out,
    );
  });

  test("--json carries no color, on a terminal with --color always too", async () => {
    const help = await world.pty(["help", "--json", "--color", "always"], { cols: GRID.wide });
    expect(hasEscape(help.raw)).toBe(false);
    const envelope: unknown = JSON.parse(help.out);
    expect(envelope).toMatchObject({ ok: true, command: "help" });
    expect(help.out.split('"internalName"').length - 1).toBeGreaterThan(FEWEST_INDEX_COMMANDS);
  });
});

describe("a refusal", () => {
  test("prints a cross on stderr with the command, its reason, its code and the exit code it ends with", async () => {
    const args = ["status", `bad${CLIPBOARD_WRITE}`];
    const run = await world.pty(args);
    expect(run.code).toBe(EXIT.unknown);
    expect(run.out).toBe("");
    const piped = await world.pipe(args);
    expect(piped.code).toBe(EXIT.unknown);
    expect(piped.out).toBe("");
    expect(piped.err).toBe(Bun.stripANSI(run.err));
    const [first = "", second = ""] = linesOf(Bun.stripANSI(run.err));
    expect(first).toStartWith(`✗ seatd status bad\\u001b]52;c;${btoa("evil")}\\u0007: unknown seat: `);
    expect(second).toBe(`  UNKNOWN_SEAT · exit ${EXIT.unknown}`);
    const colored = await world.pty([...args, "--color", "always"], { isErrOnTerminal: true });
    expect(colored.code).toBe(EXIT.unknown);
    expect(colored.raw).not.toContain(`${ESC}]`);
    expect(colored.raw).not.toContain(BEL);
    expect(Bun.stripANSI(colored.out)).toBe(piped.err);
  });

  test("usage and missing credentials keep distinct exit codes across streams", async () => {
    for (const [args, code, reason] of [
      [["status"], EXIT.usage, "missing <seat>"],
      [["whoami", "--root", `${world.dir}/nowhere`], EXIT.refused, "NO_TOKEN"],
    ] as const) {
      const piped = await world.pipe([...args]);
      expect(piped.code).toBe(code);
      expect(piped.err).toContain(reason);
      const terminal = await world.pty([...args]);
      expect(terminal.code).toBe(code);
      expect(Bun.stripANSI(terminal.err)).toBe(piped.err);
    }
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
