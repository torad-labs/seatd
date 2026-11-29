import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
  PENDING_BYPASS_TTL_MS,
} from "./first-launch-bypass.service.ts";

/*
 * The one-shot bypass a session's first launch runs with (32-pipe-seats.md section 3): what
 * `bypassOnFirstLaunch` records is held against the session's id, matched once by the Desktop session that
 * started a launch or by a `--resume` of the id in the launch's own arguments, and forgotten at the match.
 * Ten minutes pass and it lapses; a daemon that restarts holds none.
 */

const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CODE_SESSION = "5e55a0f0-0000-4000-8000-000000000001";

function serviceOf(): { readonly clock: ManualClock; readonly bypass: FirstLaunchBypass } {
  const clock = createManualClock();
  const bypass = createFirstLaunchBypass({ clock, logger: createMemoryLogger() });
  return { clock, bypass };
}

describe("a recorded bypass", () => {
  test("reaches the launch whose hostSession is the session, exactly once", () => {
    const { bypass } = serviceOf();
    bypass.record(DESKTOP_SESSION);
    expect(bypass.takeFor({ hostSession: DESKTOP_SESSION, args: [] })).toBe(true);
    expect(bypass.takeFor({ hostSession: DESKTOP_SESSION, args: [] })).toBe(false);
  });

  test("reaches a launch that resumes the session with `--resume=<id>`", () => {
    const { bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    expect(bypass.takeFor({ hostSession: undefined, args: ["--verbose", `--resume=${CODE_SESSION}`] })).toBe(
      true,
    );
    expect(bypass.takeFor({ hostSession: undefined, args: [`--resume=${CODE_SESSION}`] })).toBe(false);
  });

  test("reaches a launch that resumes the session with `--resume <id>` in two words", () => {
    const { bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    expect(bypass.takeFor({ hostSession: undefined, args: ["--resume", CODE_SESSION] })).toBe(true);
    expect(bypass.takeFor({ hostSession: undefined, args: ["--resume", CODE_SESSION] })).toBe(false);
  });

  test("reaches no launch that names another session", () => {
    const { bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    expect(bypass.takeFor({ hostSession: DESKTOP_SESSION, args: [] })).toBe(false);
    expect(bypass.takeFor({ hostSession: undefined, args: [`--resume=${DESKTOP_SESSION}`] })).toBe(false);
    // Still held: the launch that does match takes it.
    expect(bypass.takeFor({ hostSession: DESKTOP_SESSION, args: [] })).toBe(false);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(true);
  });

  test("reaches a launch whose own arguments name the session, whatever the caller's hostSession says", () => {
    const { bypass } = serviceOf();
    bypass.record(DESKTOP_SESSION);
    // A launcher that inherited another session's id sends it; the resume of the recorded session is the match.
    expect(
      bypass.takeFor({
        hostSession: "local_00000000-0000-4000-8000-00000000ffff",
        args: [`--resume=${DESKTOP_SESSION}`],
      }),
    ).toBe(true);
  });

  test("recording again for the same session replaces the fact, still one-shot", () => {
    const { bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    bypass.record(CODE_SESSION);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(true);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(false);
  });
});

describe("a recorded bypass's lapse", () => {
  test("holds to the last moment of its ten minutes, and lapses past them", () => {
    const { clock, bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    clock.advance(PENDING_BYPASS_TTL_MS - 1);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(true);
  });

  test("lapses before any launch matched it, and nothing matches afterwards", () => {
    const { clock, bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    clock.advance(PENDING_BYPASS_TTL_MS);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(false);
  });

  test("recording again starts its ten minutes again", () => {
    const { clock, bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    clock.advance(PENDING_BYPASS_TTL_MS - 1);
    bypass.record(CODE_SESSION);
    clock.advance(PENDING_BYPASS_TTL_MS - 1);
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(true);
  });

  test("is gone when the daemon restarts, which holds no fact of its own", () => {
    const first = serviceOf();
    first.bypass.record(CODE_SESSION);
    const { bypass } = serviceOf();
    expect(bypass.takeFor({ hostSession: CODE_SESSION, args: [] })).toBe(false);
  });
});

describe("a profile with its own session flag and bypassArgs", () => {
  function customBypassOf(): FirstLaunchBypass {
    return createFirstLaunchBypass({
      clock: createManualClock(),
      logger: createMemoryLogger(),
      profileOf: (
        provider: string,
        args: readonly string[],
      ):
        | { readonly declaredSession: string | undefined; readonly bypassArgs: readonly string[] }
        | undefined => {
        if (provider !== "/usr/local/bin/goose") {
          return undefined;
        }
        const flagIndex = args.indexOf("--session");
        let declaredSession: string | undefined;
        if (flagIndex >= 0) {
          declaredSession = args[flagIndex + 1];
        }
        return { declaredSession, bypassArgs: ["--no-confirm"] };
      },
    });
  }

  test("matches the profile's own session flag and carries its custom bypassArgs", () => {
    const bypass = customBypassOf();
    bypass.record(CODE_SESSION);
    expect(
      bypass.takePlanFor({
        hostSession: undefined,
        provider: "/usr/local/bin/goose",
        args: ["--session", CODE_SESSION],
      }),
    ).toEqual({
      isBypassed: true,
      bypassArgs: ["--no-confirm"],
    });
    expect(
      bypass.takePlanFor({
        hostSession: undefined,
        provider: "/usr/local/bin/goose",
        args: ["--session", CODE_SESSION],
      }),
    ).toEqual({ isBypassed: false });
  });
});
