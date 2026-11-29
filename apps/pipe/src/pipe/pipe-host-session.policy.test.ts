import { describe, expect, test } from "bun:test";
import { hostSessionOf } from "./pipe-host-session.policy.ts";

/*
 * Which Claude Desktop session a launcher names to seatd (32-pipe-seats.md section 2): the id Desktop set for the
 * session it started the launcher for, and none for anything else.
 */

const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";

function envOf(...entries: readonly (readonly [string, string])[]): Readonly<Record<string, string>> {
  return Object.fromEntries([["HOME", "/home/user"], ...entries]);
}

describe("the Desktop session a launcher names", () => {
  test("is the id Desktop set for the session it started the launcher for", () => {
    expect(hostSessionOf(envOf([VARIABLE, DESKTOP_SESSION]))).toBe(DESKTOP_SESSION);
  });

  test.each([
    ["no variable", envOf()],
    ["a value that is not Desktop's local_ id", envOf([VARIABLE, "local_not-a-session"])],
    ["a bare uuid", envOf([VARIABLE, DESKTOP_SESSION.slice("local_".length)])],
    ["Desktop's id in upper case", envOf([VARIABLE, DESKTOP_SESSION.toUpperCase()])],
    ["Desktop's id with more after it", envOf([VARIABLE, `${DESKTOP_SESSION} `])],
    // Started from inside a seat, by a program a Desktop session runs: the id names the session above it.
    ["an id inherited inside a seat", envOf([VARIABLE, DESKTOP_SESSION], ["SEATD_SEAT", "outer"])],
    [
      "an id inherited inside a seat of the fleet's name",
      envOf([VARIABLE, DESKTOP_SESSION], ["TORAD_SEAT", "outer"]),
    ],
  ])("is none, given %s", (_case, env) => {
    expect(hostSessionOf(env)).toBeUndefined();
  });
});
