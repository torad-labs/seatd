import { expect, test } from "bun:test";
import { seatTerminalEnv } from "./seat-terminal-env.ts";

const envOf = (...entries: readonly (readonly [string, string])[]): Record<string, string> =>
  Object.fromEntries(entries);

// What the seat's program reads as its terminal, for what its caller's environment said.
const ROWS: readonly (readonly [string, Record<string, string>, readonly [string, string]])[] = [
  ["nothing said: the seat's own terminal", envOf(), ["xterm-256color", "truecolor"]],
  ["a terminal the caller names wins", envOf(["TERM", "vt100"]), ["vt100", "truecolor"]],
  ["a colour depth the caller names wins", envOf(["COLORTERM", "24bit"]), ["xterm-256color", "24bit"]],
  ["an empty colour depth is the caller's choice", envOf(["COLORTERM", ""]), ["xterm-256color", ""]],
  ["dumb names no terminal: the seat's own", envOf(["TERM", "dumb"]), ["xterm-256color", "truecolor"]],
  ["an empty name is no terminal either", envOf(["TERM", ""]), ["xterm-256color", "truecolor"]],
];

test("the terminal defaults fill missing or unusable names, respect explicit colour depth and keep all else", () => {
  for (const [name, env, [term, colorterm]] of ROWS) {
    const seat = seatTerminalEnv(env);
    expect([seat.TERM, seat.COLORTERM], name).toEqual([term, colorterm]);
  }
  expect(seatTerminalEnv(envOf(["HOME", "/home/tester"], ["TERM", "dumb"], ["NO_COLOR", "1"]))).toEqual(
    envOf(
      ["TERM", "xterm-256color"],
      ["COLORTERM", "truecolor"],
      ["HOME", "/home/tester"],
      ["NO_COLOR", "1"],
    ),
  );
});
