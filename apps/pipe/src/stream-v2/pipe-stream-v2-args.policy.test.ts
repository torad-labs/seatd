import { describe, expect, test } from "bun:test";
import { pipeOptionsOf } from "../pipe/pipe-options.policy.ts";
import { parseReadV2Args } from "./pipe-stream-v2-args.policy.ts";

describe("--read-v2 CLI argument parsing", () => {
  test("defaults to --after 0 when only an absolute directory is given", () => {
    expect(parseReadV2Args(["/tmp/stream-v2-run"])).toEqual({
      directory: "/tmp/stream-v2-run",
      request: { mode: "after", cursorSeq: 0 },
    });
  });

  test("parses --after, --range, and --snapshot modes", () => {
    expect(parseReadV2Args(["/tmp/s", "--after", "12"])).toEqual({
      directory: "/tmp/s",
      request: { mode: "after", cursorSeq: 12 },
    });
    expect(parseReadV2Args(["/tmp/s", "--range", "3:9"])).toEqual({
      directory: "/tmp/s",
      request: { mode: "range", fromSeq: 3, toSeq: 9 },
    });
    expect(parseReadV2Args(["/tmp/s", "--snapshot"])).toEqual({
      directory: "/tmp/s",
      request: { mode: "snapshot" },
    });
    expect(parseReadV2Args(["/tmp/s", "--snapshot", "5"])).toEqual({
      directory: "/tmp/s",
      request: { mode: "snapshot", seq: 5 },
    });
  });

  test("a translator comes last, and reads frames but no snapshot", () => {
    expect(parseReadV2Args(["/tmp/s", "--after", "12", "--translator", "filter"])).toEqual({
      directory: "/tmp/s",
      request: { mode: "after", cursorSeq: 12 },
      translator: "filter",
    });
    expect(parseReadV2Args(["/tmp/s", "--snapshot", "--translator", "filter"])).toBe("usage");
    expect(parseReadV2Args(["/tmp/s", "--translator"])).toBe("usage");
  });

  test.each([
    ["no arguments", []],
    ["relative directory", ["relative/dir"]],
    ["unknown flag", ["/tmp/s", "--tail", "5"]],
    ["negative after", ["/tmp/s", "--after", "-1"]],
    ["descending range", ["/tmp/s", "--range", "5:3"]],
    ["zero start range", ["/tmp/s", "--range", "0:3"]],
    ["malformed range", ["/tmp/s", "--range", "1:2:3"]],
    ["non-numeric snapshot seq", ["/tmp/s", "--snapshot", "abc"]],
  ])("refuses %s", (_label, argv) => {
    expect(parseReadV2Args(argv)).toBe("usage");
  });
});

describe("--stream-v2 launcher option", () => {
  test("parses --stream-v2 before the command without consuming child flags", () => {
    expect(pipeOptionsOf(["--stream-v2", "/tmp/v2", "/bin/echo", "--stream-v2", "child"])).toMatchObject({
      streamV2: "/tmp/v2",
      command: "/bin/echo",
      args: ["--stream-v2", "child"],
    });
  });

  test("refuses duplicate or empty --stream-v2", () => {
    expect(pipeOptionsOf(["--stream-v2", "", "/bin/echo"])).toBe("usage");
    expect(pipeOptionsOf(["--stream-v2", "/tmp/a", "--stream-v2", "/tmp/b", "/bin/echo"])).toBe("usage");
  });
});
