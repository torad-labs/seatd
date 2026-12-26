import { describe, expect, test } from "bun:test";
import { inGateModeSeat } from "./_pipe-gate-mode-scene.ts";
import { toldOf } from "./_pipe-mode-scene.ts";
import { FABLE_LAUNCH, NEON } from "./_pipe-start-scene.ts";

/*
 * The sequences a session really is in bypass permissions mode for, and the ones it is not, read at the seat's own
 * edges. Refusing a bypass nobody can show the program took must not become refusing every bypass: a reused id whose
 * earlier request was answered, a mode accepted out of order, and a bypass carried to a replacement or back to the
 * program started again after a rollback all still count. A first launch whose bypass its profile spells counts too.
 */

const BYPASS = "bypassPermissions";
const USAGE = { subtype: "get_context_usage" } as const;
const SWITCH = "sw-1";
const PROFILE_BYPASS = "--dangerously-skip-permissions";

test("a settled id may be reused for bypass both before and after replacement", async () => {
  for (const [mode, settledBy] of [
    ["acceptEdits", "answer"],
    ["default", "replacement"],
  ] as const) {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode }, async (seat) => {
      await seat.other("reuse-1", USAGE);
      if (settledBy === "replacement") {
        // Not answered by the program it was asked of, it is asked again of the one that takes its place.
        await seat.switchTo(SWITCH, NEON);
        await seat.accepts(SWITCH);
      }
      await seat.answer("reuse-1", "success");
      const prior = toldOf(seat.seen(), "reuse-1");
      await seat.ask("reuse-1", BYPASS);
      await seat.answer("reuse-1", "success");
      expect(prior, settledBy).toHaveLength(1);
      expect(toldOf(seat.seen(), "reuse-1"), settledBy).toEqual([...prior, "success"]);
      expect(await seat.canApply(), settledBy).toBe(true);
    });
  }
});

test("bypass counts when accepted after a move to plan that is refused only afterwards", async () => {
  await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
    await seat.ask("p1", "plan");
    await seat.ask("b1", BYPASS);
    await seat.answer("b1", "success");
    await seat.answer("p1", "error");
    expect(await seat.canApply()).toBe(true);
  });
});

test("only an accepted bypass authorizes the replacement and reaches its argv", async () => {
  for (const [answer, seed] of [
    ["success", BYPASS],
    ["error", "default"],
    [undefined, "default"],
  ] as const) {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("b1", BYPASS);
      if (answer !== undefined) {
        await seat.answer("b1", answer);
      }
      await seat.switchTo(SWITCH, NEON);
      await seat.accepts(SWITCH);
      expect(seat.startedIn(), answer ?? "unanswered").toEqual([seed]);
      expect(await seat.canApply(), answer ?? "unanswered").toBe(seed === BYPASS);
    });
  }
});

test("a bypass status leaves a session asked off bypass out of it while the program has not answered", async () => {
  await inGateModeSeat({ model: FABLE_LAUNCH, mode: BYPASS }, async (seat) => {
    await seat.ask("m1", "default");
    await seat.says(BYPASS);
    expect(await seat.canApply()).toBe(false);
  });
});

describe("a first launch whose bypass its profile spells", () => {
  test("is the mode the session is in: its starts are applied at its own word", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, bypassArgs: [PROFILE_BYPASS] }, async (seat) => {
      expect(seat.program()?.argv).toContain(PROFILE_BYPASS);
      expect(await seat.canApply()).toBe(true);
    });
  });
});
