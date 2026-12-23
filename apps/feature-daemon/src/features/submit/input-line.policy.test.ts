import { describe, expect, test } from "bun:test";
import type { InputBox } from "#kernel/input-box.ts";
import claudeTyping from "../../../../../fixtures/screen-corpus/frames/claude-typing.json" with {
  type: "json",
};
import { hasEchoed, INPUT_UNAVAILABLE, isInputEmpty, readInputLine } from "./input-line.policy.ts";
import type { InputCell, InputCells } from "./submit.types.ts";

/** Claude Code 2.1.302 at 80 by 24, a sentence typed into its input box and erased, never submitted. */
const claudeFrames: readonly string[] = claudeTyping.frames;
/** What was typed into that box, at its longest. */
const TYPED =
  "Refactor the screen model so the hash is computed natively and only when rows change, then rerun parity";
const PLACEHOLDER = 'Try "edit <filepath> to..."';
const FRAME_COLUMNS = 80;
const RULE = "─".repeat(FRAME_COLUMNS);
const DOUBLE_RULE_COLUMNS = 40;
const DOUBLE_RULE = "═".repeat(DOUBLE_RULE_COLUMNS);
/** The shape of the text Claude Code's box shows when it is empty. */
const PLACEHOLDER_SHAPE = /^Try ".*"$/u;
const LABELED_RULE = /^={3,}(?: .+ =+)?$/u;
const ANY_LINE = /.*/u;

const squeezed = (text: string): string => text.replaceAll(/\s+/gu, "");

/** A glyph drawn two columns wide; the frames below hold no other wide glyph than these. */
const WIDE_GLYPH = /\p{Script=Han}/u;

/** Where `dim` starts in the row, or -1 when there is nothing to draw dim or the row does not show it. */
function dimStart(row: string, dim: string | undefined): number {
  if (dim === undefined) {
    return -1;
  }
  return row.indexOf(dim);
}

/** The cells one glyph is drawn in: a wide glyph takes a second, continuation cell with no text. */
function cellsOfGlyph(chars: string, style: InputCell["style"]): InputCell[] {
  if (WIDE_GLYPH.test(chars)) {
    return [
      { chars, style },
      { chars: "", style },
    ];
  }
  return [{ chars, style }];
}

/**
 * A frame's cells as the screen engine snapshots them: every glyph at normal intensity but `dim`,
 * wherever a row shows it, which is drawn with SGR 2, as the recorded session draws its placeholder. A
 * wide glyph's second column is a continuation cell with no text, which the frame's text leaves out
 * (`packages/screen-engine/native/src/lib.rs`, the snapshot beside `refresh`).
 */
function drawn(frame: string, dim?: string): () => InputCells {
  return () =>
    frame.split("\n").map((row) => {
      const at = dimStart(row, dim);
      const first = Array.from(row.slice(0, at)).length;
      const end = first + Array.from(dim ?? "").length;
      return Array.from(row).flatMap((chars, index) => {
        const style = { isDim: at !== -1 && index >= first && index < end, isInverse: false };
        return cellsOfGlyph(chars, style);
      });
    });
}

/** A frame whose cells cannot be read. */
const noCells = (): InputCells => [];

/** Claude Code's input box, as the recorded session draws it: the fixture the frames below are read with. */
const CLAUDE_CODE_BOX: InputBox = { ruleGlyph: "─", prompt: "❯", indent: 2, placeholder: PLACEHOLDER_SHAPE };

describe("profile-defined input borders", () => {
  const box: InputBox = {
    ruleGlyph: "=",
    rulePattern: LABELED_RULE,
    prompt: ">",
    indent: 2,
    placeholder: PLACEHOLDER_SHAPE,
  };

  test("a labeled box requires a dim placeholder unless its profile opts into shape alone", () => {
    const frame = `banner\n=== session label ===\n> ${PLACEHOLDER}\n=======\nstatus\n`;
    const typed = frame.replace(PLACEHOLDER, "hello");
    expect(
      readInputLine(typed, { readCells: drawn(typed), box: { ...box, placeholderStyle: "pattern" } }),
    ).toBe("hello");
    expect(readInputLine(frame, { readCells: drawn(frame, PLACEHOLDER), box })).toBe("");
    expect(readInputLine(frame, { readCells: drawn(frame), box })).toBe(PLACEHOLDER);
    expect(
      readInputLine(frame, { readCells: drawn(frame), box: { ...box, placeholderStyle: "pattern" } }),
    ).toBe("");
  });
});

/** A frame read as a seat whose harness draws Claude Code's box. */
function readClaudeBox(frame: string, readCells: () => InputCells): string {
  return readInputLine(frame, { readCells, box: CLAUDE_CODE_BOX });
}

test("a plain terminal drops blank rows and trailing whitespace, preserving indentation and order", () => {
  const options = { readCells: noCells, box: undefined };
  expect(readInputLine("", options)).toBe("");
  expect(readInputLine("   \n\t\n\n", options)).toBe("");
  const plain = "   > hello\nsecond";
  expect(readInputLine("   > hello   \r\n\n   \nsecond\n", options)).toBe(plain);
  expect(readInputLine(plain, options)).toBe(plain);
});

describe("reading Claude Code's input box", () => {
  const boxFrames = claudeFrames.filter((frame) => frame.includes("\n❯"));

  test("the recorded typing sequence reads only the prompt and reaches the complete wrapped echo", () => {
    const typed = boxFrames.filter((frame) => !frame.includes(PLACEHOLDER));
    const lines = typed.map((frame) => readClaudeBox(frame, drawn(frame)));
    const target = squeezed(TYPED);
    expect(lines.filter((line) => isInputEmpty(line) || !target.startsWith(squeezed(line)))).toEqual([]);
    const wrapped =
      "Refactor the screen model so the hash is computed natively and only when\nrows change, then rerun parity";
    expect(lines).toContain(wrapped);
    expect(hasEchoed(wrapped, { text: TYPED })).toBe(true);
  });

  test("only the lowest box is live, including when the user clears it", () => {
    const history = `${RULE}\n❯ an older box\n${RULE}\n${RULE}\n❯`;
    const frame = `${history}\u00a0hello\n${RULE}\n  status\n`;
    const cleared = `${history}\n${RULE}\n  status\n`;
    expect(readClaudeBox(frame, drawn(frame))).toBe("hello");
    expect(readClaudeBox(cleared, drawn(cleared))).toBe("");
  });

  test("neither an unfinished box nor a dialog selector counts as input, even with a broad echo pattern", () => {
    const partial = `banner\n${RULE}\n❯ hello\n  status\n`;
    const selector = `${RULE}\n Accessing workspace:\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n`;
    for (const frame of [partial, selector]) {
      const line = readClaudeBox(frame, drawn(frame));
      expect(line).toBe(INPUT_UNAVAILABLE);
      expect(isInputEmpty(line)).toBe(false);
      expect(["hello", "Yes", "1"].filter((text) => hasEchoed(line, { text }))).toEqual([]);
      expect(hasEchoed(line, { text: "No, exit", echoPattern: ANY_LINE })).toBe(false);
    }
  });
});

describe("reading a seat whose harness draws another box, a composer, or none", () => {
  test("only matching borders switch plain output to a composer, without guessing dim text is a placeholder", () => {
    const frame = `banner\n${RULE}\n❯ hello\n${RULE}\n  status\n`;
    const readCells = drawn(frame);
    const box: InputBox = { ruleGlyph: "═", prompt: ">>", indent: 3, placeholder: undefined };
    expect(readInputLine(frame, { readCells, box: undefined })).toBe(frame.trimEnd());
    expect(readInputLine(frame, { readCells, box })).toBe(INPUT_UNAVAILABLE);
    const own = `banner\n${DOUBLE_RULE}\n>> Try "this"\n   second row\n${DOUBLE_RULE}\nstatus\n`;
    expect(readInputLine(own, { readCells: drawn(own, 'Try "this"'), box })).toBe('Try "this"\nsecond row');
  });
});

describe("telling Claude Code's placeholder from text typed in its shape", () => {
  test("only fully dim cells prove the placeholder is not a typed command in every recorded frame", () => {
    const placeholders = claudeFrames.filter((frame) => frame.includes(`\n❯\u00a0${PLACEHOLDER}\n`));
    expect(placeholders.length).toBeGreaterThan(0);
    for (const frame of placeholders) {
      expect(readClaudeBox(frame, drawn(frame, PLACEHOLDER))).toBe("");
      expect(readClaudeBox(frame, drawn(frame))).toBe(PLACEHOLDER);
      expect(readClaudeBox(frame, noCells)).toBe(PLACEHOLDER);
      const text = 'Try "another command"';
      const typed = frame.replace(PLACEHOLDER, text);
      const line = readClaudeBox(typed, drawn(typed));
      expect(line).toBe(text);
      expect(hasEchoed(line, { text })).toBe(true);
      expect(readClaudeBox(typed, drawn(typed, 'Try "another'))).toBe(text);
    }
  });
});

describe("telling a placeholder from typed text behind a prompt drawn with a wide glyph", () => {
  /** A configured box whose prompt takes three columns for its two characters. */
  const WidePromptBox: InputBox = {
    ruleGlyph: "─",
    prompt: "界>",
    indent: 2,
    placeholder: PLACEHOLDER_SHAPE,
  };
  const frame = `banner\n${RULE}\n界> ${PLACEHOLDER}\n${RULE}\nstatus\n`;

  test("a three-column prompt still distinguishes a dim placeholder from the same words typed", () => {
    expect(readInputLine(frame, { readCells: drawn(frame, PLACEHOLDER), box: WidePromptBox })).toBe("");
    expect(readInputLine(frame, { readCells: drawn(frame), box: WidePromptBox })).toBe(PLACEHOLDER);
    const otherPrompt = drawn(`banner\n${RULE}\n囗> ${PLACEHOLDER}\n${RULE}\nstatus\n`, PLACEHOLDER);
    expect(readInputLine(frame, { readCells: otherPrompt, box: WidePromptBox })).toBe(PLACEHOLDER);
  });
});

describe("judging the input line", () => {
  test("only an empty line is empty", () => {
    expect(isInputEmpty("")).toBe(true);
    expect(isInputEmpty(" ")).toBe(false);
    expect(isInputEmpty("> ")).toBe(false);
  });
});
