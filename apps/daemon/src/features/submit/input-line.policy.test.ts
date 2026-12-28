import { describe, expect, test } from "bun:test";
import type { InputBox } from "#kernel/input-box.ts";
import claudeTyping from "../../../../../fixtures/screen-corpus/frames/claude-typing.json" with {
  type: "json",
};
import { INPUT_UNAVAILABLE, isInputEmpty, readInputLine, showsInputBox } from "./input-line.policy.ts";
import { hasEchoed } from "./paste-echo.policy.ts";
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

/** A frame read as a seat whose harness draws Claude Code's box. */
function readClaudeBox(frame: string, readCells: () => InputCells): string {
  return readInputLine(frame, { readCells, box: CLAUDE_CODE_BOX });
}

describe("reading Claude Code's input box", () => {
  const boxFrames = claudeFrames.filter((frame) => frame.includes("\n❯"));

  test("the recording goes from empty placeholder to typed prefixes and a complete wrapped echo", () => {
    const firstBox = claudeFrames.findIndex((frame) => frame.includes("\n❯"));
    expect(firstBox).toBeGreaterThan(0);
    for (const frame of claudeFrames.slice(0, firstBox)) {
      expect(showsInputBox(frame, CLAUDE_CODE_BOX)).toBe(false);
    }
    for (const frame of boxFrames) {
      expect(showsInputBox(frame, CLAUDE_CODE_BOX)).toBe(true);
    }
    const placeholderFrames = boxFrames.filter((frame) => frame.includes(PLACEHOLDER));
    expect(placeholderFrames.length).toBeGreaterThan(0);
    for (const frame of placeholderFrames) {
      expect(isInputEmpty(readClaudeBox(frame, drawn(frame, PLACEHOLDER)))).toBe(true);
    }
    for (const frame of boxFrames.filter((candidate) => !candidate.includes(PLACEHOLDER))) {
      const line = readClaudeBox(frame, drawn(frame));
      expect(isInputEmpty(line)).toBe(false);
      expect(squeezed(TYPED).startsWith(squeezed(line))).toBe(true);
    }
    const wrapped = boxFrames.find((frame) => frame.includes("\n  rows change, then rerun parity\n"));
    expect(wrapped).toBeDefined();
    const line = readClaudeBox(wrapped ?? "", drawn(wrapped ?? ""));
    expect(line).toBe(
      "Refactor the screen model so the hash is computed natively and only when\nrows change, then rerun parity",
    );
    expect(hasEchoed(line, { text: TYPED })).toBe(true);
  });
});

test("only the lowest complete box supplies a draft; incomplete borders and dialog selectors never echo", () => {
  for (const [label, frame, expected] of [
    ["blank", `banner\n${RULE}\n❯\n${RULE}\n  status\n`, ""],
    ["cleared", `${RULE}\n❯ an older box\n${RULE}\n${RULE}\n❯\n${RULE}\n  status\n`, ""],
    ["bottom", `${RULE}\n❯ an older box\n${RULE}\n${RULE}\n❯\u00a0hello\n${RULE}\n  status\n`, "hello"],
    ["no bottom", `banner\n${RULE}\n❯ hello\n  status\n`, INPUT_UNAVAILABLE],
    [
      "trust",
      `${RULE}\n Accessing workspace:\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n`,
      INPUT_UNAVAILABLE,
    ],
    [
      "exit",
      `${RULE}\n Accessing workspace:\n\n ❯ No, exit\n   Yes, I trust this folder\n`,
      INPUT_UNAVAILABLE,
    ],
  ] as const) {
    const line = readClaudeBox(frame, drawn(frame));
    expect(line, label).toBe(expected);
    expect(isInputEmpty(line), label).toBe(expected === "");
    expect(showsInputBox(frame, CLAUDE_CODE_BOX), label).toBe(expected !== INPUT_UNAVAILABLE);
    expect(hasEchoed(line, { text: "hello" }), label).toBe(expected === "hello");
    expect(hasEchoed(line, { text: "1" }), label).toBe(false);
    expect(hasEchoed(line, { text: "Yes" }), label).toBe(false);
  }
  expect(hasEchoed(INPUT_UNAVAILABLE, { text: "No, exit", echoPattern: ANY_LINE })).toBe(false);
  expect(["", " ", "> "].filter(isInputEmpty)).toEqual([""]);
});

test("the same frame needs the configured border, prompt and indent; a plain terminal reads it whole", () => {
  const box: InputBox = { ruleGlyph: "═", prompt: ">>", indent: 3, placeholder: undefined };
  for (const [frame, expected] of [
    [
      `banner\n${DOUBLE_RULE}\n>> first row\n   second row\n${DOUBLE_RULE}\nstatus\n`,
      "first row\nsecond row",
    ],
    [`${DOUBLE_RULE}\n>> Try "this"\n${DOUBLE_RULE}\n`, 'Try "this"'],
    [
      `banner\n${DOUBLE_RULE}\n>> Try "this"\n   second row\n${DOUBLE_RULE}\nstatus\n`,
      'Try "this"\nsecond row',
    ],
    [`banner\n${RULE}\n❯ hello\n${RULE}\n`, INPUT_UNAVAILABLE],
    [`banner\n${RULE}\n❯ hello\n${RULE}\n  status\n`, INPUT_UNAVAILABLE],
  ] as const) {
    const readCells = drawn(frame, 'Try "this"');
    expect(readInputLine(frame, { readCells, box }), frame).toBe(expected);
    expect(readInputLine(frame, { readCells, box: undefined }), frame).toBe(frame.trimEnd());
  }
  // Blank rows and what trails a row are dropped; an indent and the rows' order are not.
  const plain = "   > hello\nsecond";
  for (const [screen, expected] of [
    ["", ""],
    ["   \n\t\n\n", ""],
    ["   > hello   \r\n\n   \nsecond\n", plain],
    [plain, plain],
  ] as const) {
    const label = JSON.stringify(screen);
    expect(readInputLine(screen, { readCells: noCells, box: undefined }), label).toBe(expected);
  }
});

/** A configured box whose borders are `=` rules, the top one with a label in it. */
const LABELED_BOX: InputBox = {
  ruleGlyph: "=",
  rulePattern: LABELED_RULE,
  prompt: ">",
  indent: 2,
  placeholder: PLACEHOLDER_SHAPE,
};

describe("telling a placeholder from text typed in its shape", () => {
  test("only fully dim cells prove a placeholder in every recorded frame, unless a profile opts into shape alone", () => {
    const placeholders = claudeFrames.filter((frame) => frame.includes(`\n❯\u00a0${PLACEHOLDER}\n`));
    expect(placeholders.length).toBeGreaterThan(0);
    for (const [index, frame] of placeholders.entries()) {
      const label = `placeholder frame ${index}`;
      expect(readClaudeBox(frame, drawn(frame, PLACEHOLDER)), label).toBe("");
      expect(readClaudeBox(frame, drawn(frame)), label).toBe(PLACEHOLDER);
      expect(readClaudeBox(frame, noCells), label).toBe(PLACEHOLDER);
      const text = 'Try "another command"';
      const typed = frame.replace(PLACEHOLDER, text);
      const line = readClaudeBox(typed, drawn(typed));
      expect(line, label).toBe(text);
      expect(hasEchoed(line, { text }), label).toBe(true);
      expect(readClaudeBox(typed, drawn(typed, 'Try "another')), label).toBe(text);
    }

    const labeled = `banner\n=== session label ===\n> ${PLACEHOLDER}\n=======\nstatus\n`;
    const typed = labeled.replace(PLACEHOLDER, "hello");
    const byShape: InputBox = { ...LABELED_BOX, placeholderStyle: "pattern" };
    expect(readInputLine(typed, { readCells: drawn(typed), box: byShape })).toBe("hello");
    expect(readInputLine(labeled, { readCells: drawn(labeled, PLACEHOLDER), box: LABELED_BOX })).toBe("");
    expect(readInputLine(labeled, { readCells: drawn(labeled), box: LABELED_BOX })).toBe(PLACEHOLDER);
    expect(readInputLine(labeled, { readCells: drawn(labeled), box: byShape })).toBe("");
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

  test("only matching dim cells after the full wide prompt hide the placeholder", () => {
    expect(readInputLine(frame, { readCells: drawn(frame, PLACEHOLDER), box: WidePromptBox })).toBe("");
    expect(readInputLine(frame, { readCells: drawn(frame), box: WidePromptBox })).toBe(PLACEHOLDER);
    const otherPrompt = drawn(`banner\n${RULE}\n囗> ${PLACEHOLDER}\n${RULE}\nstatus\n`, PLACEHOLDER);
    expect(readInputLine(frame, { readCells: otherPrompt, box: WidePromptBox })).toBe(PLACEHOLDER);
  });
});
