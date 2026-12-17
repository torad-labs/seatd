import { describe, expect, test } from "bun:test";
import { buildHelloResult, helloCapabilities, PORT_CAPABILITIES } from "./capabilities.ts";
import { CAPTURE_CAPABILITY, MAX_CAPTURE_LINES, parseCapture, readCaptureResult } from "./verb-capture.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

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

  test("is offered after every existing capability and uses ordinary seat authorization", () => {
    const capabilities = helloCapabilities(VERB_CAPABILITIES);
    expect(capabilities.slice(0, PORT_CAPABILITIES.length)).toEqual([...PORT_CAPABILITIES]);
    expect(capabilities[PORT_CAPABILITIES.length + 1]).toBe(CAPTURE_CAPABILITY);
    expect(
      buildHelloResult({ daemon: { kind: "source", bun: "1.4.5" }, holder: undefined }).protocolVersion,
    ).toBe(1);
    expect(verbSpecOf("capture")).toMatchObject({ verbClass: "ordinary", targetArgument: "seat" });
  });

  test("ignores future fields while preserving text and truncation", () => {
    expect(readCaptureResult({ text: "line\n", isTruncated: true, future: "ignored" })).toEqual({
      ok: true,
      value: { text: "line\n", isTruncated: true },
    });
    expect(readCaptureResult({ text: "line\n", isTruncated: "yes" }).ok).toBe(false);
  });
});
