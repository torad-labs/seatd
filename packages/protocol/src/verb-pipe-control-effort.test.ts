import { describe, expect, test } from "bun:test";
import {
  type PipeControlArguments,
  type PipeControlResult,
  parsePipeControl,
  pipeControlArgumentsOf,
} from "./verb-pipe-control.ts";
import { pipeControlResultOf, readPipeControlResult } from "./verb-pipe-control-results.ts";

/*
 * `setEffort`: the thinking level a live pipe seat runs at. seatd carries the program's own word for it and holds no
 * list of levels, so a program's new level needs no seatd release; what it checks is only that the word is one line
 * of printable text. A reply says the level, how it was set, and whether Desktop keeps it.
 */

/** One character past the longest level `setEffort` takes. */
const OVER_LONGEST_EFFORT = 65;

describe("pipeControl setEffort arguments", () => {
  test("round-trips setEffort with a trimmed level", () => {
    const args: PipeControlArguments = {
      seat: "local_11111111-2222-4333-8444-555555555555",
      action: { kind: "setEffort", effort: "max" },
    };
    expect(parsePipeControl(pipeControlArgumentsOf(args))).toEqual({ ok: true, value: args });
    expect(parsePipeControl({ seat: "eli", action: { kind: "setEffort", effort: "  high  " } })).toEqual({
      ok: true,
      value: { seat: "eli", action: { kind: "setEffort", effort: "high" } },
    });
  });

  test("takes a level seatd knows nothing about, because the program names the levels", () => {
    expect(
      parsePipeControl({ seat: "eli", action: { kind: "setEffort", effort: "a-level-no-seatd-knows" } }).ok,
    ).toBe(true);
  });

  test("refuses an effort that is empty, over-long, or carries control characters", () => {
    const refusals = [
      { kind: "setEffort", effort: "" },
      { kind: "setEffort", effort: "   " },
      { kind: "setEffort", effort: "a".repeat(OVER_LONGEST_EFFORT) },
      { kind: "setEffort", effort: "hi\u0007gh" },
      { kind: "setEffort" },
      { kind: "setEffort", effort: 3 },
    ];
    for (const action of refusals) {
      expect(parsePipeControl({ seat: "eli", action }).ok).toBe(false);
    }
  });
});

describe("pipeControl setEffort results", () => {
  test("round-trips a level set through Desktop and one set in the launcher alone", () => {
    const throughDesktop: PipeControlResult = {
      seat: "eli",
      kind: "setEffort",
      effort: "high",
      via: "desktop",
      isPersistedInDesktop: true,
      note: "Effort updated",
    };
    expect(readPipeControlResult(pipeControlResultOf(throughDesktop))).toEqual({
      ok: true,
      value: throughDesktop,
    });

    const launcherOnly: PipeControlResult = {
      seat: "eli",
      kind: "setEffort",
      effort: "max",
      via: "pipe",
      isPersistedInDesktop: false,
    };
    expect(pipeControlResultOf(launcherOnly)).toEqual({
      seat: "eli",
      kind: "setEffort",
      effort: "max",
      via: "pipe",
      persistedInDesktop: false,
    });
    expect(readPipeControlResult(pipeControlResultOf(launcherOnly))).toEqual({
      ok: true,
      value: launcherOnly,
    });
  });

  test("an effort that was not set carries status and reason alone", () => {
    const unset: PipeControlResult = {
      seat: "eli",
      kind: "setEffort",
      status: "unsupported",
      reason: "pipe seat eli launcher does not advertise effort control",
    };
    expect(pipeControlResultOf(unset)).toEqual({
      seat: "eli",
      kind: "setEffort",
      status: "unsupported",
      reason: unset.reason,
    });
    expect(readPipeControlResult(pipeControlResultOf(unset))).toEqual({ ok: true, value: unset });
    // A reply that says it was set must say both via and whether Desktop keeps it, or it does not read.
    expect(readPipeControlResult({ seat: "eli", kind: "setEffort", effort: "high" }).ok).toBe(false);
    expect(
      readPipeControlResult({ seat: "eli", kind: "setEffort", effort: "high", via: "sideways" }).ok,
    ).toBe(false);
  });
});
