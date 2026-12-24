import { describe, expect, test } from "bun:test";
import { MAX_CAPTURE_LINES, parseCapture, readCaptureResult } from "./verb-capture.ts";

const FRACTIONAL_LINES = 1.5;

describe("bounded scrollback capture protocol", () => {
  test("defaults the line count and refuses unbounded or malformed capture requests", () => {
    expect(parseCapture({ seat: "builder-a" })).toEqual({
      ok: true,
      value: { seat: "builder-a", lines: 1000 },
    });
    for (const lines of [0, -1, MAX_CAPTURE_LINES + 1, FRACTIONAL_LINES, "all"]) {
      expect(parseCapture({ seat: "builder-a", lines }).ok).toBe(false);
    }
  });

  test("ignores future fields while preserving text and truncation", () => {
    expect(readCaptureResult({ text: "line\n", isTruncated: true, future: "ignored" })).toEqual({
      ok: true,
      value: { text: "line\n", isTruncated: true },
    });
    expect(readCaptureResult({ text: "line\n", isTruncated: "yes" }).ok).toBe(false);
  });
});
