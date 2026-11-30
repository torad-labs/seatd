import { describe, expect, test } from "bun:test";
import type { InputBox, InputComposer } from "#kernel/input-box.ts";
import claudeTyping from "../../../../../fixtures/screen-corpus/frames/claude-typing.json" with {
  type: "json",
};
import {
  hasEchoed,
  INPUT_UNAVAILABLE,
  isInputBoxScrolled,
  isInputEmpty,
  readInputLine,
  showsInputBox,
} from "./input-line.policy.ts";

// Whether a frame shows the input box a seat's harness profile names, which a paste waits for
// (15-fleet-commands.md section 4.5): Claude Code draws none for a few seconds after it starts.

const claudeFrames: readonly string[] = claudeTyping.frames;
const FRAME_COLUMNS = 80;
const RULE = "─".repeat(FRAME_COLUMNS);
const HALF_RULE = "─".repeat(FRAME_COLUMNS / 2);
const PLACEHOLDER_SHAPE = /^Try ".*"$/u;
/** Claude Code's profile: a labeled rule, and the top rule of a box scrolled past its text's start. */
const LABELED_RULE = /^─{3,}(?: .+ ─+)?$/u;
const SCROLLED_RULE = /^─{3,} ↑ \d+ more ─+(?: .+ ─+)?$/u;
const COMPOSER_PATTERN = /^› (?<input>.+)$/dgmu;
const COMPOSER_PLACEHOLDER = /^Ask anything$/u;
const CLAUDE_CODE_BOX: InputBox = { ruleGlyph: "─", prompt: "❯", indent: 2, placeholder: PLACEHOLDER_SHAPE };

describe("whether a frame shows the input box, so a paste may start", () => {
  const firstBox = claudeFrames.findIndex((frame) => frame.includes("\n❯"));

  test("the frames Claude Code draws as it starts, before its box, show none", () => {
    expect(firstBox).toBeGreaterThan(0);
    for (const frame of claudeFrames.slice(0, firstBox)) {
      expect(showsInputBox(frame, CLAUDE_CODE_BOX)).toBe(false);
    }
  });

  test("every frame that draws the box shows it, empty or holding text", () => {
    for (const frame of claudeFrames.filter((candidate) => candidate.includes("\n❯"))) {
      expect(showsInputBox(frame, CLAUDE_CODE_BOX)).toBe(true);
    }
  });

  test("a box with no rule under it, or a dialog's selector, is no box", () => {
    expect(showsInputBox(`banner\n${RULE}\n❯ hello\n  status\n`, CLAUDE_CODE_BOX)).toBe(false);
    const trustPrompt = `${RULE}\n Accessing workspace:\n\n ❯ No, exit\n   Yes, I trust this folder\n`;
    expect(showsInputBox(trustPrompt, CLAUDE_CODE_BOX)).toBe(false);
  });

  test("a box scrolled past its text's start shows, with no prompt drawn", () => {
    const scrolled: InputBox = { ...CLAUDE_CODE_BOX, rulePattern: LABELED_RULE, scrolledRule: SCROLLED_RULE };
    const frame = `banner\n${HALF_RULE} ↑ 3 more ${HALF_RULE}\n  the end of a long paste\n${RULE}\n`;
    expect(showsInputBox(frame, scrolled)).toBe(true);
  });

  test("a named session's scrolled box shows, its top rule ending in the session's name", () => {
    const scrolled: InputBox = { ...CLAUDE_CODE_BOX, rulePattern: LABELED_RULE, scrolledRule: SCROLLED_RULE };
    const frame = `banner\n─── ↑ 1 more ${HALF_RULE} eli-midday ─\n  the end of a long paste\n${RULE}\n`;
    expect(showsInputBox(frame, scrolled)).toBe(true);
    expect(isInputBoxScrolled(frame, scrolled)).toBe(true);
  });

  test("a row shaped like a scrolled top rule above an unscrolled box does not make the box scrolled", () => {
    const scrolled: InputBox = { ...CLAUDE_CODE_BOX, rulePattern: LABELED_RULE, scrolledRule: SCROLLED_RULE };
    const frame = `─── ↑ 2 more ${HALF_RULE}\n\n${RULE}\n❯ some typed text\n${RULE}\n`;
    expect(isInputBoxScrolled(frame, scrolled)).toBe(false);
  });

  test("a harness with a composer returns unavailable when a dialog hides the composer", () => {
    const composer: InputComposer = { patterns: [COMPOSER_PATTERN], placeholder: COMPOSER_PLACEHOLDER };
    const dialog = "Allow tool execution?\n  1. Yes\n  2. No\n";
    const line = readInputLine(dialog, { readCells: () => [], box: undefined, composer });
    expect(line).toBe(INPUT_UNAVAILABLE);
    expect(isInputEmpty(line)).toBe(false);
    expect(hasEchoed(line, { text: "Yes" })).toBe(false);
    expect(hasEchoed(line, { text: "1" })).toBe(false);
  });
});
