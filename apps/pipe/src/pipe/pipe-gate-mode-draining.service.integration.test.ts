import { describe, expect, test } from "bun:test";
import { inGateModeSeat } from "./_pipe-gate-mode-scene.ts";
import { answerLine, askLine, modesOn, saidLine } from "./_pipe-mode-scene.ts";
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

test("a draining success cannot grant bypass, under its original id or a reused one", async () => {
  for (const [id, asked, reuse] of [
    ["m1", "acceptEdits", true],
    ["own-m1", BYPASS, false],
  ] as const) {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.ask(id, asked);
      await seat.stall();
      seat.queue(answerLine(id, "success"));
      await seat.switchBehind(SWITCH, NEON);
      expect(seat.startedIn(), id).toEqual(["default"]);
      if (reuse) {
        seat.host.send(`${askLine(id, BYPASS)}\n`);
      }
      await seat.release(id);
      await seat.reads(SWITCH);
      await seat.accepts(SWITCH);
      if (reuse) {
        await seat.reads(BYPASS);
        await seat.answer(id, "error");
      }
      expect(await seat.canApply(), id).toBe(false);
    });
  }
});

test("a draining mode is never the replacement's word, even across another request and switch", async () => {
  for (const interleave of [false, true]) {
    await inGateModeSeat({ model: FABLE_LAUNCH, mode: "default" }, async (seat) => {
      await seat.stall();
      seat.queue(saidLine(BYPASS));
      if (interleave) {
        seat.queueStall();
      }
      await seat.switchTo(SWITCH, NEON);
      expect(seat.startedIn()).toEqual(["default"]);
      await seat.release();
      await until(() => seat.seen().includes(saidLine(BYPASS)), "the drained mode reached Desktop");
      if (interleave) {
        await seat.other("ctx-1", { subtype: "get_context_usage" });
        await seat.release();
      }
      await seat.accepts(SWITCH);
      if (interleave) {
        await seat.answer("ctx-1", "success");
      }
      expect(await seat.canApply()).toBe(false);
      const third = await seat.switchFromTranslator("sw-2", OPUS);
      await seat.accepts("sw-2");
      expect(modesOn(third?.argv ?? [])).toEqual(["default"]);
    });
  }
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
