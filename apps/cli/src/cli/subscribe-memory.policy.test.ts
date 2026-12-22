import { expect, test } from "bun:test";
import { parseCommandLine } from "./command-line.policy.ts";

/*
 * `subscribe --memory-below` on the command line: it takes the place of a seat, a group or every seat, the recovery
 * level is always above the low one, and a flag about a seat's events is refused rather than ignored.
 */

const CWD = "/work/project";
const TEN_GIB = 10_737_418_240;
const ELEVEN_GIB = 11_811_160_064;
const TWELVE_GIB = 12_884_901_888;

test("--memory-below follows the host's memory, which has recovered a tenth above it unless a level is given", () => {
  expect(parseCommandLine({ argv: ["subscribe", "--memory-below", "10G"], cwd: CWD })).toMatchObject({
    kind: "run",
    command: {
      name: "subscribe",
      target: { kind: "memory", belowBytes: TEN_GIB, recoveredBytes: ELEVEN_GIB },
      isUntilStdinCloses: false,
    },
  });
  const argv = ["subscribe", "--memory-below=10G", "--memory-recovered=12G", "--until-stdin-closes"];
  expect(parseCommandLine({ argv, cwd: CWD })).toMatchObject({
    kind: "run",
    command: {
      target: { kind: "memory", belowBytes: TEN_GIB, recoveredBytes: TWELVE_GIB },
      isUntilStdinCloses: true,
    },
  });
});

test("the smallest level still has a recovery level above it", () => {
  expect(parseCommandLine({ argv: ["subscribe", "--memory-below", "1"], cwd: CWD })).toMatchObject({
    command: { target: { belowBytes: 1, recoveredBytes: 2 } },
  });
});

test("the refused spellings each say why", () => {
  for (const [argv, reason] of [
    [[], "subscribe requires <seat>, --group <group>, --all, or --memory-below <size>"],
    [["w", "--memory-below", "10G"], "subscribe takes only one of"],
    [["--all", "--memory-below", "10G"], "subscribe takes only one of"],
    [["--group", "g", "--memory-below", "10G"], "subscribe takes only one of"],
    [["--memory-below", "lots"], "--memory-below must be a size"],
    [["--memory-below", "10G", "--memory-recovered", "lots"], "--memory-recovered must be a size"],
    [
      ["--memory-below", "10G", "--memory-recovered", "10G"],
      "--memory-recovered must be above --memory-below",
    ],
    [
      ["--memory-below", "10G", "--memory-recovered", "9G"],
      "--memory-recovered must be above --memory-below",
    ],
    [["w", "--memory-recovered", "12G"], "subscribe --memory-recovered needs --memory-below"],
    [["--memory-below", "10G", "--silent-for", "1m"], "subscribe --memory-below follows the host's memory"],
    [["--memory-below", "10G", "--events", "exit"], "subscribe --memory-below follows the host's memory"],
    [["--memory-below", "10G", "--requester", "me"], "subscribe --memory-below follows the host's memory"],
    [["--memory-below", "10G", "--assessed"], "subscribe --memory-below follows the host's memory"],
  ] as const) {
    const parsed = parseCommandLine({ argv: ["subscribe", ...argv], cwd: CWD });
    expect(parsed).toMatchObject({ kind: "usage", reason: expect.stringContaining(reason) });
  }
});
