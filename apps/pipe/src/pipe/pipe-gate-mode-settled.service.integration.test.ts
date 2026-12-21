import { describe, expect, test } from "bun:test";
import { inGateModeSeat } from "./_pipe-gate-mode-scene.ts";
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

describe("a bypass the program took", () => {
  test("counts when its id was reused only after the request before it was answered", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async (seat) => {
      await seat.other("reuse-1", USAGE);
      await seat.answer("reuse-1", "success");
      await seat.ask("reuse-1", BYPASS);
      await seat.answer("reuse-1", "success");
      expect(await seat.canApply()).toBe(true);
    });
  });

  test("counts when accepted after a move to plan that is refused only afterwards", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("p1", "plan");
      await seat.ask("b1", BYPASS);
      await seat.answer("b1", "success");
      await seat.answer("p1", "error");
      expect(await seat.canApply()).toBe(true);
    });
  });

  test("counts under an id the replacement reuses, once the request before it was settled", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      // Left unanswered on the program being replaced: Desktop is told that request failed as the switch settles it.
      await seat.other("reuse-1", USAGE);
      await seat.switchTo(SWITCH, NEON);
      await seat.accepts(SWITCH);
      await seat.ask("reuse-1", BYPASS);
      await seat.answer("reuse-1", "success");
      expect(await seat.canApply()).toBe(true);
    });
  });

  test("is carried to its replacement", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("b1", BYPASS);
      await seat.answer("b1", "success");
      await seat.switchTo(SWITCH, NEON);
      await seat.accepts(SWITCH);
      expect(seat.startedIn()).toEqual([BYPASS]);
      expect(await seat.canApply()).toBe(true);
    });
  });
});

describe("a bypass the program did not take", () => {
  test("is not taken when it was left unanswered and the program was replaced", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("b1", BYPASS);
      await seat.switchTo(SWITCH, NEON);
      await seat.accepts(SWITCH);
      expect(seat.startedIn()).toEqual(["default"]);
      expect(await seat.canApply()).toBe(false);
    });
  });

  test("leaves a session asked off bypass out of it while the program has not answered", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: BYPASS }, async (seat) => {
      await seat.ask("m1", "default");
      await seat.says(BYPASS);
      expect(await seat.canApply()).toBe(false);
    });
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
