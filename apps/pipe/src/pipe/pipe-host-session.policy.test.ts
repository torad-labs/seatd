import { expect, test } from "bun:test";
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

test("only Desktop's exact local id belongs to the launcher, never the id inherited inside a seat", () => {
  const uuid = DESKTOP_SESSION.slice("local_".length);
  expect(hostSessionOf(envOf([VARIABLE, DESKTOP_SESSION]))).toBe(DESKTOP_SESSION);
  // An invalid character anywhere, including a separator or the prefix, invalidates the entire id.
  const corrupted = Array.from(
    DESKTOP_SESSION,
    (_, at) => `${DESKTOP_SESSION.slice(0, at)}!${DESKTOP_SESSION.slice(at + 1)}`,
  );
  const invalid = [
    uuid,
    DESKTOP_SESSION.toUpperCase(),
    `${DESKTOP_SESSION} `,
    "local_not-a-session",
    ...corrupted,
  ];
  expect(invalid.filter((id) => hostSessionOf(envOf([VARIABLE, id])) !== undefined)).toEqual([]);
  expect(hostSessionOf(envOf())).toBeUndefined();
  expect(hostSessionOf(envOf([VARIABLE, DESKTOP_SESSION], ["SEATD_SEAT", "outer"]))).toBeUndefined();
  expect(hostSessionOf(envOf([VARIABLE, DESKTOP_SESSION], ["TORAD_SEAT", "outer"]))).toBeUndefined();
});
