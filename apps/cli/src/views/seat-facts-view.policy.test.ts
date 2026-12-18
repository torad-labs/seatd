import { describe, expect, test } from "bun:test";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { seatInfoBlock, seatProcessCheckBlock, whoamiBlock } from "./seat-facts-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const PID = 42;
const EXIT_CODE = 3;

describe("seatInfo", () => {
  test("the seat's name, then its facts in rows whose values begin at one column", () => {
    const lines = seatInfoBlock({
      seat: "b",
      state: "live",
      pid: PID,
      exitCode: undefined,
      signal: undefined,
      foreground: { pid: PID, command: "bash" },
      viewers: 1,
      isRetainedOnExit: false,
      outputLog: undefined,
    }).map(plainText);
    expect(lines).toEqual([
      "b",
      "  state         live",
      "  pid           42",
      "  foreground    bash (pid 42)",
      "  viewers       1",
      "  kept on exit  no",
      "  output log    none",
    ]);
  });

  test("a seat whose process ended says with what", () => {
    const lines = seatInfoBlock({
      seat: "b",
      state: "exited",
      pid: undefined,
      exitCode: EXIT_CODE,
      signal: undefined,
      foreground: undefined,
      viewers: 0,
      isRetainedOnExit: true,
      outputLog: "/r/b.log",
    }).map(plainText);
    expect(lines).toContain("  exit code     3");
    expect(lines).toContain("  pid           none");
    expect(lines).toContain("  kept on exit  yes");
  });

  test("a seat Claude Desktop started names the Desktop session, by the id that reaches it", () => {
    const desktopSession = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
    const lines = seatInfoBlock({
      seat: "desk",
      state: "live",
      pid: PID,
      exitCode: undefined,
      signal: undefined,
      foreground: undefined,
      viewers: 0,
      isRetainedOnExit: false,
      outputLog: undefined,
      hostSession: desktopSession,
    }).map(plainText);
    expect(lines).toContain(`  desktop       ${desktopSession}`);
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
    expect(whoamiBlock({ seat: "b" }, WIDE).map(plainText)).toEqual(["b"]);
  });
});
