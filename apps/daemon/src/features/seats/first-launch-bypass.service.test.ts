import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
  PENDING_BYPASS_TTL_MS,
} from "./first-launch-bypass.service.ts";

/*
 * The one-shot bypass a session's first launch runs with: what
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
  test("reaches no launch that names another session", () => {
    const { bypass } = serviceOf();
    bypass.record(CODE_SESSION);
    expect(bypass.takePlanFor({ hostSession: DESKTOP_SESSION, args: [] }).isBypassed).toBe(false);
    expect(
      bypass.takePlanFor({ hostSession: undefined, args: [`--resume=${DESKTOP_SESSION}`] }).isBypassed,
    ).toBe(false);
    // Still held: the launch that does match consumes it, even across different spellings.
    expect(bypass.takePlanFor({ hostSession: undefined, args: ["--resume", CODE_SESSION] }).isBypassed).toBe(
      true,
    );
    expect(bypass.takePlanFor({ hostSession: CODE_SESSION, args: [] }).isBypassed).toBe(false);
  });

  test("reaches a launch whose own arguments name the session, whatever the caller's hostSession says", () => {
    const { bypass } = serviceOf();
    bypass.record(DESKTOP_SESSION);
    // A launcher that inherited another session's id sends it; the resume of the recorded session is the match.
    expect(
      bypass.takePlanFor({
        hostSession: "local_00000000-0000-4000-8000-00000000ffff",
        args: [`--resume=${DESKTOP_SESSION}`],
      }).isBypassed,
    ).toBe(true);
  });
});

describe("a recorded bypass's lapse", () => {
  test("only the re-recorded session survives the original deadline, still for just one launch", () => {
    const { clock, bypass } = serviceOf();
    bypass.record(DESKTOP_SESSION);
    bypass.record(CODE_SESSION);
    // Another daemon sees neither pending grant, even while both are live in this one.
    expect(serviceOf().bypass.takePlanFor({ hostSession: CODE_SESSION, args: [] }).isBypassed).toBe(false);
    clock.advance(PENDING_BYPASS_TTL_MS - 1);
    bypass.record(CODE_SESSION);
    clock.advance(1);
    expect(bypass.takePlanFor({ hostSession: DESKTOP_SESSION, args: [] }).isBypassed).toBe(false);
    clock.advance(PENDING_BYPASS_TTL_MS - 2);
    expect(bypass.takePlanFor({ hostSession: CODE_SESSION, args: [] }).isBypassed).toBe(true);
    expect(bypass.takePlanFor({ hostSession: CODE_SESSION, args: [] }).isBypassed).toBe(false);
  });
});
