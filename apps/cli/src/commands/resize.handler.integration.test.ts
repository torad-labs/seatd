import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { parseCommandLine } from "../cli/command-line.policy.ts";
import { EXIT, runCli } from "./_pipe-control-cli.ts";

/**
 * `seatd resize` against a real client over a real unix socket: what the daemon receives is the canonical
 * arm of the `resize` verb, and what the command answers is the size it was given. Only the daemon is a
 * stand-in, one for each run.
 */

function run(
  argv: readonly string[],
  reply: JsonValue = { ok: true, result: {} },
): ReturnType<typeof runCli> {
  return runCli(argv, { reply, verb: "resize", capabilities: [] });
}

describe("resize", () => {
  test("asks for the seat's canonical grid, never one viewer's crop, and says the size it asked for", async () => {
    const args = ["resize", "builder-a", "200x60"];
    const size = { seat: "builder-a", cols: 200, rows: 60 };
    const human = await run(args);
    expect(human.code).toBe(EXIT.ok);
    expect(human.asked).toEqual([{ verb: "resize", args: size }]);
    expect(human.out).toEqual(["+ resized builder-a to 200x60"]);
    expect(human.err).toEqual([]);
    const wire = await run([...args, "--json"]);
    expect(wire.code).toBe(human.code);
    expect(wire.asked).toEqual(human.asked);
    expect(wire.out.map((line) => JSON.parse(line))).toEqual([{ ok: true, command: "resize", result: size }]);
    expect(wire.err).toEqual([]);
  });

  test("a size outside the daemon bounds is refused by the daemon, not the parser", async () => {
    const refused = await run(["resize", "builder-a", "5000x24"], {
      ok: false,
      error: "MALFORMED",
      reason: "cols must be between 2 and 1000",
    });
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.out).toEqual([]);
    expect(refused.err[0]).toContain("cols must be between 2 and 1000");
    expect(refused.err[1]).toBe("  MALFORMED - exit 4");
    expect(refused.asked).toEqual([{ verb: "resize", args: { seat: "builder-a", cols: 5000, rows: 24 } }]);
  });
});

describe("resize's command line", () => {
  test("a size that is not <cols>x<rows> in whole numbers is a usage failure and nothing is sent", () => {
    for (const size of [
      "80",
      "80x",
      "x24",
      "0x24",
      "80x0",
      "80x24x1",
      "eightyx24",
      "80.5x24",
      "-80x24",
      "80 x 24",
    ]) {
      expect(parseCommandLine({ argv: ["resize", "builder-a", size], cwd: "/" })).toMatchObject({
        kind: "usage",
        command: "resize",
      });
    }
    expect(parseCommandLine({ argv: ["resize", "builder-a"], cwd: "/" })).toMatchObject({
      kind: "usage",
      command: "resize",
    });
  });
});
