import { describe, expect, test } from "bun:test";
import { parseCommandLine } from "./command-line.policy.ts";

/*
 * `bypassOnFirstLaunch` on the command line (32-pipe-seats.md section 3): it takes the session id and
 * nothing else, and a line without one is a usage failure that names the command.
 */

const CWD = "/home/user/project";

describe("bypassOnFirstLaunch's line", () => {
  test("parses the session it names, with the global options wherever they sit", () => {
    expect(
      parseCommandLine({
        argv: ["--json", "bypassOnFirstLaunch", "local_2c9c7404-6835-4311-8fff-b11ab2550f7c"],
        cwd: CWD,
      }),
    ).toMatchObject({
      kind: "run",
      command: { name: "bypassOnFirstLaunch", sessionId: "local_2c9c7404-6835-4311-8fff-b11ab2550f7c" },
    });
    expect(
      parseCommandLine({ argv: ["bypassOnFirstLaunch", "5e55a0f0-0000-4000-8000-000000000001"], cwd: CWD }),
    ).toMatchObject({
      kind: "run",
      command: { name: "bypassOnFirstLaunch", sessionId: "5e55a0f0-0000-4000-8000-000000000001" },
    });
  });

  test.each([
    ["no session at all", ["bypassOnFirstLaunch"]],
    ["a word too many", ["bypassOnFirstLaunch", "local_2c9c7404-6835-4311-8fff-b11ab2550f7c", "extra"]],
    [
      "an option it does not take",
      ["bypassOnFirstLaunch", "--session", "local_2c9c7404-6835-4311-8fff-b11ab2550f7c"],
    ],
  ])("refuses %s as a usage that names the command", (_case, argv) => {
    expect(parseCommandLine({ argv, cwd: CWD })).toMatchObject({
      kind: "usage",
      command: "bypassOnFirstLaunch",
    });
  });
});
