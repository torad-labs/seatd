import { describe, expect, test } from "bun:test";
import { whoamiWire } from "../cli/wire-json.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { seatInfoBlock, seatProcessCheckBlock, whoamiBlock } from "./seat-facts-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const PID = 42;
const EXIT_CODE = 3;

describe("seatInfo", () => {
  test("live and retained seats show only their own process and Desktop facts", () => {
    const desktopSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
    const live = {
      seat: "b",
      state: "live",
      pid: PID,
      exitCode: undefined,
      signal: undefined,
      foreground: { pid: PID, command: "bash" },
      viewers: 1,
      isRetainedOnExit: false,
      outputLog: undefined,
      hostSession: desktopSession,
    } as const;
    expect(seatInfoBlock(live).map(plainText)).toEqual([
      "b",
      "  state         live",
      "  pid           42",
      "  foreground    bash (pid 42)",
      "  viewers       1",
      "  kept on exit  no",
      "  output log    none",
      `  desktop       ${desktopSession}`,
    ]);

    const retained = seatInfoBlock({
      ...live,
      state: "exited",
      pid: undefined,
      exitCode: EXIT_CODE,
      foreground: undefined,
      viewers: 0,
      isRetainedOnExit: true,
      outputLog: "/r/b.log",
      hostSession: undefined,
    }).map(plainText);
    expect(retained).toContain("  exit code     3");
    expect(retained).toContain("  pid           none");
    expect(retained).toContain("  kept on exit  yes");
    expect(retained.join("\n")).not.toContain("desktop");
  });
});

describe("seatInfo for a seat the system ended", () => {
  test("a seat whose process was ended by a signal names the signal", () => {
    const lines = seatInfoBlock({
      seat: "b",
      state: "exited",
      pid: undefined,
      exitCode: undefined,
      signal: "SIGKILL",
      foreground: undefined,
      viewers: 0,
      isRetainedOnExit: false,
      outputLog: undefined,
    }).map(plainText);
    expect(lines).toContain("  signal        SIGKILL");
  });
});

describe("seatProcessCheck", () => {
  test("the verdict and what it was checked against, foreground unknown where it is not proven", () => {
    const lines = seatProcessCheckBlock({
      seat: "b",
      pid: PID,
      procStart: "99",
      state: "owned",
      isForeground: undefined,
    }).map(plainText);
    expect(lines).toEqual([
      "b",
      "  verdict     owned",
      "  pid         42",
      "  start       99",
      "  foreground  unknown",
    ]);
  });
});

describe("whoami", () => {
  test("who the token names, and its kind when the daemon says", () => {
    expect(whoamiBlock({ seat: "host", kind: "host" }, WIDE).map(plainText)).toEqual(["host · host token"]);
    // A seat can be named "host"; neither view should infer a kind from its name.
    const named = { seat: "host", kind: "seat" } as const;
    expect(whoamiBlock(named, WIDE).map(plainText)).toEqual(["host · seat token"]);
    expect(JSON.stringify(whoamiWire(named))).toBe('{"seat":"host","kind":"seat"}');
    const older = { seat: "host" };
    expect(whoamiBlock(older, WIDE).map(plainText)).toEqual(["host"]);
    expect(JSON.stringify(whoamiWire(older))).toBe('{"seat":"host"}');
  });
});
