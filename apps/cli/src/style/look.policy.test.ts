import { describe, expect, test } from "bun:test";
import { type Look, lookOf } from "./look.policy.ts";

const COLUMNS = { terminal: 80, pipe: 60 } as const;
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

test("automatic color needs a capable terminal; explicit choices override both stream and environment", () => {
  const auto = (env: Record<string, string>): Look => lookOf({ env, choice: "auto", stream: TERMINAL });
  expect(auto(utf8())).toMatchObject({ isColor: true, isLive: true, isAscii: false });
  expect(auto(utf8("NO_COLOR=")).isColor).toBe(true);
  expect(auto(utf8("NO_COLOR=1"))).toMatchObject({ isColor: false, isLive: true });
  expect(auto(utf8("TERM=dumb"))).toMatchObject({ isColor: false, isLive: false });
  expect(lookOf({ env: utf8("NO_COLOR=1", "TERM=dumb"), choice: "always", stream: PIPE }).isColor).toBe(true);
  expect(lookOf({ env: utf8(), choice: "never", stream: TERMINAL }).isColor).toBe(false);
});

test("a pipe still uses the locale for glyphs unless forced to ASCII", () => {
  const piped = (env: Record<string, string>): Look => lookOf({ env, choice: "auto", stream: PIPE });
  expect(piped(envOf("LC_CTYPE=en_US.utf8"))).toMatchObject({
    isAscii: false,
    isColor: false,
    isLive: false,
  });
  expect(piped(utf8("SEATD_ASCII=1")).isAscii).toBe(true);
  expect(piped(utf8("SEATD_ASCII=0")).isAscii).toBe(false);
  expect(piped(utf8("LC_ALL=C")).isAscii).toBe(true);
  expect(piped({}).isAscii).toBe(true);
});

describe("width", () => {
  test("uses COLUMNS only where there is no reported width", () => {
    const env = utf8(`COLUMNS=${COLUMNS.pipe}`);
    expect(lookOf({ env, choice: "auto", stream: TERMINAL }).width).toBe(COLUMNS.terminal);
    const fallback = { isTty: true, columns: 0 };
    expect(lookOf({ env, choice: "auto", stream: fallback }).width).toBe(COLUMNS.pipe);
    expect(lookOf({ env, choice: "auto", stream: PIPE }).width).toBe(COLUMNS.pipe);
    expect(lookOf({ env: utf8(), choice: "auto", stream: PIPE }).width).toBeUndefined();
    expect(lookOf({ env: utf8("COLUMNS=wide"), choice: "auto", stream: PIPE }).width).toBeUndefined();
    expect(lookOf({ env: utf8("COLUMNS=0"), choice: "auto", stream: PIPE }).width).toBeUndefined();
  });
});
