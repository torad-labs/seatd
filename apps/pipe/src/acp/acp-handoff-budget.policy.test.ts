import { expect, test } from "bun:test";
import { clipHandoffText, fitHandoffTurns } from "./acp-handoff-budget.policy.ts";

const TEXT_BUDGET = 100;
const TINY_BUDGET = 3;
const LARGE_REPEATS = 250;
const MID_REPEATS = 20;
const TURN_BUDGET = 1300;
const FILLER = `Assistant: ${"nonessential progress ".repeat(LARGE_REPEATS)}`;
const LONG_BRIEF = `User: ${"preserve these details. ".repeat(MID_REPEATS * 2)}`;
const SHORT_BRIEF = "User: keep the release untouched.";

test("clipping unbroken text preserves both ends and does not split surrogate pairs", () => {
  const text = `開${"🧪".repeat(LARGE_REPEATS)}終`;
  const clipped = clipHandoffText(text, TEXT_BUDGET);

  expect(clipped).toStartWith("開🧪");
  expect(clipped).toEndWith("🧪終");
  expect(clipped.isWellFormed()).toBe(true);
  expect(clipped.length).toBeLessThanOrEqual(TEXT_BUDGET);
  expect(clipHandoffText(text, TINY_BUDGET).length).toBeLessThanOrEqual(TINY_BUDGET);
  expect(fitHandoffTurns([FILLER], TINY_BUDGET).length).toBeLessThanOrEqual(TINY_BUDGET);
});

test("a long user brief can borrow the other end's unused budget without losing either instruction", () => {
  for (const [where, turns, expected] of [
    ["only user brief", [LONG_BRIEF, FILLER], [LONG_BRIEF]],
    ["long opening", [LONG_BRIEF, FILLER, SHORT_BRIEF], [LONG_BRIEF, SHORT_BRIEF]],
    ["long closing", [SHORT_BRIEF, FILLER, LONG_BRIEF], [SHORT_BRIEF, LONG_BRIEF]],
  ] as const) {
    const handoff = fitHandoffTurns(turns, TURN_BUDGET);
    for (const turn of expected) {
      expect(handoff, where).toContain(turn);
    }
    expect(handoff.length, where).toBeLessThanOrEqual(TURN_BUDGET);
  }
});
