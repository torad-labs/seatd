import { describe, expect, test } from "bun:test";
import { parseReadV2Args } from "./pipe-stream-v2-args.policy.ts";

describe("--read-v2 CLI argument parsing", () => {
  test("selects the cursor, inclusive range or snapshot, defaulting to the beginning", () => {
    expect(parseReadV2Args(["/tmp/stream-v2-run"])).toEqual({
      directory: "/tmp/stream-v2-run",
      request: { mode: "after", cursorSeq: 0 },
    });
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

  test("invalid locations and cursors return usage instead of reading a stream", () => {
    for (const [reason, argv] of [
      ["no arguments", []],
      ["relative directory", ["relative/dir"]],
      ["unknown flag", ["/tmp/s", "--tail", "5"]],
      ["negative after", ["/tmp/s", "--after", "-1"]],
      ["descending range", ["/tmp/s", "--range", "5:3"]],
      ["zero start range", ["/tmp/s", "--range", "0:3"]],
      ["malformed range", ["/tmp/s", "--range", "1:2:3"]],
      ["non-numeric snapshot seq", ["/tmp/s", "--snapshot", "abc"]],
    ] as const) {
      expect(parseReadV2Args(argv), reason).toBe("usage");
    }
  });
});
