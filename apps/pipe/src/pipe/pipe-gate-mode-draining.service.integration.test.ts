import { describe, expect, test } from "bun:test";
import { inGateModeSeat } from "./_pipe-gate-mode-scene.ts";
import { answerLine, modesOn, saidLine } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import { FABLE_LAUNCH, NEON, OPUS } from "./_pipe-start-scene.ts";

/*
 * A program's output can still be draining to Desktop when its replacement has started. Nothing it says or answers
 * then is the replacement's word: the replacement runs in the mode its own argv names, and the launcher must judge
 * it by that. Each case holds Desktop's side at a stall line, queues the draining word behind it, switches models,
 * and then reads both the mode the replacement was started in and whether its starts are applied at its own word.
 */

const BYPASS = "bypassPermissions";
const SWITCH = "sw-1";

describe("a replaced program's answer that drains after its replacement started", () => {
  test("accepts no bypass the replacement was asked for under the same id and refused", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("m1", "acceptEdits");
      await seat.stall();
      seat.queue(answerLine("m1", "success"));
      await seat.switchTo(SWITCH, NEON);
      expect(seat.startedIn()).toEqual(["default"]);
      await seat.ask("m1", BYPASS);
      await seat.release("m1");
      await seat.accepts(SWITCH);
      await seat.answer("m1", "error");
      expect(await seat.canApply()).toBe(false);
    });
  });

  test("settles no mode of its own under an id of its own", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask("own-m1", BYPASS);
      await seat.stall();
      seat.queue(answerLine("own-m1", "success"));
      await seat.switchTo(SWITCH, NEON);
      await seat.release("own-m1");
      await seat.accepts(SWITCH);
      expect(seat.startedIn()).toEqual(["default"]);
      expect(await seat.canApply()).toBe(false);
    });
  });
});

describe("a replaced program's mode that drains after its replacement started", () => {
  test("puts the replacement in no mode the program before it says it is in", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.stall();
      seat.queue(saidLine(BYPASS));
      await seat.switchTo(SWITCH, NEON);
      expect(seat.startedIn()).toEqual(["default"]);
      await seat.release();
      await until(() => seat.seen().includes(saidLine(BYPASS)), "the drained mode reached Desktop");
      await seat.accepts(SWITCH);
      expect(await seat.canApply()).toBe(false);
    });
  });
});

describe("a replaced program's mode read while its output is still draining", () => {
  test("is no word of the replacement, whatever Desktop asks the replacement meanwhile", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.stall();
      seat.queue(saidLine(BYPASS));
      seat.queueStall();
      await seat.switchTo(SWITCH, NEON);
      expect(seat.startedIn()).toEqual(["default"]);
      // The replaced program's mode is read off its draining output, before the replacement's own output is read.
      await seat.release();
      await until(() => seat.seen().includes(saidLine(BYPASS)), "the drained mode reached Desktop");
      // Anything Desktop asks the replacement now takes what was said with it, unless the word ended with its program.
      await seat.other("ctx-1", { subtype: "get_context_usage" });
      await seat.release();
      await seat.accepts(SWITCH);
      await seat.answer("ctx-1", "success");
      expect(await seat.canApply()).toBe(false);
      const third = await seat.switchFromTranslator("sw-2", OPUS);
      await seat.accepts("sw-2");
      expect(modesOn(third?.argv ?? [])).toEqual(["default"]);
    });
  });
});

describe("two modes a program says before it refuses the one Desktop asked for", () => {
  test("are read in the order they came, so its replacement is judged by the mode it started in", async () => {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: BYPASS }, async (seat) => {
      await seat.ask("m1", "default");
      await seat.says("acceptEdits");
      await seat.says(BYPASS);
      await seat.answer("m1", "error");
      await seat.switchTo(SWITCH, NEON);
      await seat.accepts(SWITCH);
      const startedInBypass = seat.startedIn().includes(BYPASS);
      expect(await seat.canApply()).toBe(startedInBypass);
    });
  });
});
