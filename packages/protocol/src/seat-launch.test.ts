import { describe, expect, test } from "bun:test";
import type { JsonObject } from "./json-value.types.ts";
import {
  boundedArgv,
  LAUNCH_ARGUMENT_CUT_MARKER,
  MAX_LAUNCH_ARGV_UNITS,
  readSeatLaunchSection,
  writeSeatLaunchSection,
} from "./seat-launch.ts";
import { readSeatInfoResult } from "./verb-seat-info.ts";

const STARTED_AT = 1_795_000_000_000;
const PROMPT_UNITS = 10_000;
const HIGH_SURROGATE_AT_EDGE = 3;
const PROGRAM = "/usr/bin/claude";

const SEAT_INFO: JsonObject = {
  seat: "review-a",
  state: "live",
  pid: 42,
  exitCode: null,
  signal: null,
  foreground: null,
  viewers: 0,
  remainsOnExit: false,
  outputLog: null,
};

describe("a seat's launch section", () => {
  test("keeps an argv that fits whole, and reads back what it wrote", () => {
    const written = writeSeatLaunchSection({
      argv: [PROGRAM, "--print", "review"],
      workDir: "/srv/review",
      requester: "seat:lead-a",
      startedAt: STARTED_AT,
    });
    expect(written).toEqual({
      argv: [PROGRAM, "--print", "review"],
      isArgvCut: false,
      workDir: "/srv/review",
      requester: "seat:lead-a",
      startedAt: STARTED_AT,
    });
    expect(readSeatLaunchSection({ launch: written })).toEqual({
      argv: [PROGRAM, "--print", "review"],
      isArgvCut: false,
      workDir: "/srv/review",
      requester: "seat:lead-a",
      startedAt: STARTED_AT,
    });
  });
});

describe("a seat's launch argv held to its budget", () => {
  test("cuts the argument that crosses the budget, leaves the rest out and says so", () => {
    const bounded = boundedArgv([PROGRAM, "--print", "x".repeat(PROMPT_UNITS), "--model", "opus"]);
    expect(bounded.isCut).toBe(true);
    const [program, flag, prompt, ...rest] = bounded.argv;
    expect([program, flag]).toEqual([PROGRAM, "--print"]);
    expect(prompt?.endsWith(LAUNCH_ARGUMENT_CUT_MARKER)).toBe(true);
    expect(rest).toEqual([]);
    expect(bounded.argv.join("").length).toBe(MAX_LAUNCH_ARGV_UNITS);
  });
});

describe("a seat's launch section, cut and read back", () => {
  test("never splits a surrogate pair where it cuts", () => {
    const room = MAX_LAUNCH_ARGV_UNITS - LAUNCH_ARGUMENT_CUT_MARKER.length;
    // The pair would straddle the cut: its high half is the last unit that fits.
    const argument = `${"x".repeat(room - 1)}😀${"y".repeat(HIGH_SURROGATE_AT_EDGE)}`;
    const [cut] = boundedArgv([argument]).argv;
    expect(cut).toBe(`${"x".repeat(room - 1)}${LAUNCH_ARGUMENT_CUT_MARKER}`);
  });

  test("is undefined from a daemon that predates it, for null, and for a section this build cannot read", () => {
    expect(readSeatLaunchSection({})).toBeUndefined();
    expect(readSeatLaunchSection({ launch: null })).toBeUndefined();
    expect(readSeatLaunchSection({ launch: { argv: [PROGRAM] } })).toBeUndefined();
  });

  test("reads a launch whose process does not exist yet, and an unknown requester, as undefined parts", () => {
    expect(
      readSeatLaunchSection({
        launch: { argv: null, isArgvCut: false, workDir: "/srv", requester: null, startedAt: null },
      }),
    ).toEqual({
      argv: undefined,
      isArgvCut: false,
      workDir: "/srv",
      requester: undefined,
      startedAt: undefined,
    });
  });

  test("rides on seatInfo after its other fields, which an older reply without it still passes", () => {
    const older = readSeatInfoResult(SEAT_INFO);
    expect(older.ok && older.value.launch).toBeUndefined();
    const newer = readSeatInfoResult({
      ...SEAT_INFO,
      launch: {
        argv: [PROGRAM],
        isArgvCut: false,
        workDir: "/srv",
        requester: "host",
        startedAt: STARTED_AT,
      },
    });
    expect(newer.ok && newer.value.launch?.requester).toBe("host");
  });
});
