import { describe, expect, test } from "bun:test";
import {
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
/** The bound the verb holds a session's id to, as its own file names it. */
const MAX_SESSION_LENGTH = 256;

describe("bypassOnFirstLaunch", () => {
  test("reads back the session the fact is about", () => {
    expect(parseBypassFirstLaunch({ session: FACT.session })).toEqual({ ok: true, value: FACT });
    expect(parseBypassFirstLaunch({ session: "5e55a0f0-0000-4000-8000-000000000001" })).toEqual({
      ok: true,
      value: { session: "5e55a0f0-0000-4000-8000-000000000001" },
    });
  });

  test("only nonempty session strings through the inclusive bound are admitted, with no echo on refusal", () => {
    const session = "x".repeat(MAX_SESSION_LENGTH);
    expect(parseBypassFirstLaunch({ session })).toEqual({ ok: true, value: { session } });
    expect(parseBypassFirstLaunch({ session: 7 })).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
    for (const value of ["", `${session}x`]) {
      expect(parseBypassFirstLaunch({ session: value })).toEqual({
        ok: false,
        error: { code: "MALFORMED", reason: "bypassOnFirstLaunch session must be 1 to 256 characters" },
      });
    }
  });

  test("answers the empty object, and reads a field it does not know as nothing", () => {
    expect(readBypassFirstLaunchResult({ recorded: true })).toEqual({ ok: true, value: {} });
    expect(readBypassFirstLaunchResult("ok")).toMatchObject({ ok: false, error: { code: "MALFORMED" } });
  });
});
