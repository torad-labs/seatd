import { describe, expect, test } from "bun:test";
import { saidLine } from "./_pipe-mode-scene.ts";
import { createModeSaidBuffer } from "./pipe-mode-said.service.ts";

/*
 * The word a program says of its own permission mode counts only while the stream it is read from is the stream of
 * the program the record is of. Replacements can stack — a seat can have a second and a third program started while
 * the first one's output is still draining — so each program the record moves on to is owed the start of its own
 * output before a word counts again.
 */

const BYPASS = "bypassPermissions";
const STEP = {
  /** The record moved on to a replacement: `ModeWatch.carry()`. */
  ended: "ended",
  /** A program's own output began: the relay's `attachStream`. */
  restarted: "restarted",
} as const;

type Step = (typeof STEP)[keyof typeof STEP];

/** What the buffer gives after `steps`, when the program says `bypassPermissions` at the end of them. */
function saidAfter(steps: readonly Step[]): string | undefined {
  const buffer = createModeSaidBuffer();
  for (const step of steps) {
    if (step === STEP.ended) {
      buffer.end();
    } else {
      buffer.restart();
    }
  }
  buffer.note(saidLine(BYPASS));
  return buffer.take();
}

describe("the word a program says of its mode", () => {
  test.each([
    ["the first program, before anything replaced it", [], BYPASS],
    ["its own stream, once the launch attached it", [STEP.restarted], BYPASS],
    ["a program the record has moved on from", [STEP.ended], undefined],
    ["the replacement, once its own output began", [STEP.ended, STEP.restarted], BYPASS],
    ["a predecessor still draining behind two started replacements", [STEP.ended, STEP.ended], undefined],
    [
      "the middle of two stacked replacements, whose own output never ran",
      [STEP.ended, STEP.ended, STEP.restarted],
      undefined,
    ],
    [
      "the last of two stacked replacements, once its own output began",
      [STEP.ended, STEP.ended, STEP.restarted, STEP.restarted],
      BYPASS,
    ],
    ["a stream attached with no replacement owed one", [STEP.restarted, STEP.restarted], BYPASS],
  ])("is %s: %p", (_what: string, steps: readonly Step[], expected: string | undefined) => {
    expect(saidAfter(steps)).toBe(expected);
  });

  test("is taken once, and the program must say it again to be read again", () => {
    const buffer = createModeSaidBuffer();
    buffer.note(saidLine(BYPASS));
    expect(buffer.take()).toBe(BYPASS);
    expect(buffer.take()).toBeUndefined();
  });

  test("is not admitted later by the start that clears the last replacement owed one", () => {
    const buffer = createModeSaidBuffer();
    buffer.end();
    buffer.note(saidLine(BYPASS));
    buffer.restart();
    expect(buffer.take()).toBeUndefined();
  });

  test("is dropped, not kept for the replacement, when the record moves on before it is taken", () => {
    const buffer = createModeSaidBuffer();
    buffer.note(saidLine(BYPASS));
    buffer.end();
    buffer.restart();
    expect(buffer.take()).toBeUndefined();
  });
});
