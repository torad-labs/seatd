import { describe, expect, test } from "bun:test";
import type { JsonObject } from "./json-value.types.ts";
import {
  BYPASS_FIRST_LAUNCH_VERB,
  type BypassFirstLaunchArguments,
  parseBypassFirstLaunch,
  readBypassFirstLaunchResult,
} from "./verb-bypass-first-launch.ts";

/*
 * `bypassOnFirstLaunch` on the wire (32-pipe-seats.md section 3): the session id reads back as it was sent,
 * a fact of any shape a caller may name is refused before it is held, and the answer is the empty object
 * every caller reads.
 */

const FACT: BypassFirstLaunchArguments = { session: "local_2c9c7404-6835-4311-8fff-b11ab2550f7c" };
/** One past the bound the verb holds a session's id to, as its own file names it. */
const MAX_SESSION_LENGTH = 256;

describe("bypassOnFirstLaunch", () => {
  test("reads back the session the fact is about", () => {
    expect(parseBypassFirstLaunch({ session: FACT.session })).toEqual({ ok: true, value: FACT });
    expect(parseBypassFirstLaunch({ session: "5e55a0f0-0000-4000-8000-000000000001" })).toEqual({
      ok: true,
      value: { session: "5e55a0f0-0000-4000-8000-000000000001" },
    });
  });

  test("is offered behind first-launch-bypass, at the next place after the last verb's", () => {
    expect(BYPASS_FIRST_LAUNCH_VERB.capability).toBe("first-launch-bypass");
    expect(BYPASS_FIRST_LAUNCH_VERB.addedCapabilities).toEqual([
      { capability: "first-launch-bypass", place: 39, optIn: undefined },
    ]);
  });

  const refusals: readonly [string, JsonObject][] = [
    ["no session at all", {}],
    ["a session that is not a string", { session: 7 }],
    ["an empty session", { session: "" }],
    ["a session past the length bound", { session: "x".repeat(MAX_SESSION_LENGTH + 1) }],
  ];
  test.each(refusals)("refuses %s", (_case, args) => {
    expect(parseBypassFirstLaunch(args)).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });

  test("a refusal's reason names the bound and does not echo the session", () => {
    const refused = parseBypassFirstLaunch({ session: "x".repeat(MAX_SESSION_LENGTH + 1) });
    if (refused.ok) {
      throw new Error("the over-long session was not refused");
    }
    expect(refused.error.reason).toBe("bypassOnFirstLaunch session must be 1 to 256 characters");
  });

  test("answers the empty object, and reads a field it does not know as nothing", () => {
    expect(readBypassFirstLaunchResult({})).toEqual({ ok: true, value: {} });
    expect(readBypassFirstLaunchResult({ recorded: true })).toEqual({ ok: true, value: {} });
    expect(readBypassFirstLaunchResult("ok")).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });
});
