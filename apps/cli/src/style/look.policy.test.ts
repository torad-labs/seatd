import { describe, expect, test } from "bun:test";
import { lookOf } from "./look.policy.ts";

const COLUMNS = { terminal: 80, pipe: 60, ignored: 200, fallback: 70 } as const;
const TERMINAL: { isTty: boolean; columns: number } = { isTty: true, columns: COLUMNS.terminal };
const PIPE: { isTty: boolean; columns: undefined } = { isTty: false, columns: undefined };

/** Environment variables from `NAME=value` words, as a shell spells them. */
function envOf(...assignments: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    assignments.map((assignment) => {
      const at = assignment.indexOf("=");
      return [assignment.slice(0, at), assignment.slice(at + 1)];
    }),
  );
}

/** A UTF-8 terminal's environment, with more variables when given. */
function utf8(...more: readonly string[]): Record<string, string> {
  return envOf("LANG=C.UTF-8", "TERM=xterm-256color", ...more);
}

describe("color", () => {
  test("auto colors a terminal and not a pipe", () => {
    expect(lookOf({ env: utf8(), choice: "auto", stream: TERMINAL }).isColor).toBe(true);
    expect(lookOf({ env: utf8(), choice: "auto", stream: PIPE }).isColor).toBe(false);
  });

  test("auto draws no color on a terminal with NO_COLOR set and not empty, or TERM=dumb", () => {
    expect(lookOf({ env: utf8("NO_COLOR=1"), choice: "auto", stream: TERMINAL }).isColor).toBe(false);
    expect(lookOf({ env: utf8("NO_COLOR="), choice: "auto", stream: TERMINAL }).isColor).toBe(true);
    expect(lookOf({ env: utf8("TERM=dumb"), choice: "auto", stream: TERMINAL }).isColor).toBe(false);
  });

  test("always colors any stream whatever NO_COLOR and TERM say, and never colors none", () => {
    const env = utf8("NO_COLOR=1", "TERM=dumb");
    expect(lookOf({ env, choice: "always", stream: PIPE }).isColor).toBe(true);
    expect(lookOf({ env: utf8(), choice: "never", stream: TERMINAL }).isColor).toBe(false);
  });
});

describe("glyphs", () => {
  test("are Unicode in a UTF-8 locale, on a terminal and in a pipe alike", () => {
    expect(lookOf({ env: utf8(), choice: "auto", stream: TERMINAL }).isAscii).toBe(false);
    expect(lookOf({ env: envOf("LC_CTYPE=en_US.utf8"), choice: "auto", stream: PIPE }).isAscii).toBe(false);
  });

  test("are ASCII with SEATD_ASCII=1, in a locale that is not UTF-8, or with no locale at all", () => {
    expect(lookOf({ env: utf8("SEATD_ASCII=1"), choice: "auto", stream: TERMINAL }).isAscii).toBe(true);
    expect(lookOf({ env: utf8("SEATD_ASCII=0"), choice: "auto", stream: TERMINAL }).isAscii).toBe(false);
    expect(lookOf({ env: utf8("LC_ALL=C"), choice: "auto", stream: PIPE }).isAscii).toBe(true);
    expect(lookOf({ env: {}, choice: "auto", stream: PIPE }).isAscii).toBe(true);
  });
});

describe("width", () => {
  test("is the terminal's on a terminal, and COLUMNS only in a pipe", () => {
    const ignored = utf8(`COLUMNS=${COLUMNS.ignored}`);
    expect(lookOf({ env: ignored, choice: "auto", stream: TERMINAL }).width).toBe(COLUMNS.terminal);
    expect(lookOf({ env: utf8(), choice: "auto", stream: PIPE }).width).toBeUndefined();
    const piped = utf8(`COLUMNS=${COLUMNS.pipe}`);
    expect(lookOf({ env: piped, choice: "auto", stream: PIPE }).width).toBe(COLUMNS.pipe);
    expect(lookOf({ env: utf8("COLUMNS=wide"), choice: "auto", stream: PIPE }).width).toBeUndefined();
  });

  test("falls back on COLUMNS for a terminal that reports no width", () => {
    const stream = { isTty: true, columns: 0 };
    const env = utf8(`COLUMNS=${COLUMNS.fallback}`);
    expect(lookOf({ env, choice: "auto", stream }).width).toBe(COLUMNS.fallback);
  });
});
