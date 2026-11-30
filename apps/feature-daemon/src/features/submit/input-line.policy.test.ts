import { describe, expect, test } from "bun:test";
import type { InputBox } from "#kernel/input-box.ts";
import claudeTyping from "../../../../../fixtures/screen-corpus/frames/claude-typing.json" with {
  type: "json",
};
import {
  hasEchoed,
  hasPasteEndMarker,
  INPUT_UNAVAILABLE,
  isInputEmpty,
  readInputLine,
} from "./input-line.policy.ts";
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
const PASTE_END = "\u001b[201~";
const PASTE_END_C1 = "\u009b201~";
const PASTE_END_ZERO = "\u001b[0201~";
const PASTE_END_C1_ZERO = "\u009b00201~";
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

  test("a labeled top border excludes surrounding output from the empty input", () => {
    const frame = `banner\n=== session label ===\n> ${PLACEHOLDER}\n=======\nstatus\n`;
    expect(readInputLine(frame, { readCells: drawn(frame, PLACEHOLDER), box })).toBe("");
  });

  test("a labeled border still allows typed input to be confirmed", () => {
    const frame = "banner\n=== session label ===\n> hello\n=======\nstatus\n";
    expect(readInputLine(frame, { readCells: drawn(frame), box })).toBe("hello");
  });

  test("a profile can recognize an unstyled placeholder", () => {
    const frame = `banner\n=== session label ===\n> ${PLACEHOLDER}\n=======\nstatus\n`;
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

describe("reading the input line from a frame", () => {
  const rows: readonly { readonly name: string; readonly frame: string; readonly line: string }[] = [
    { name: "an empty frame has an empty input line", frame: "", line: "" },
    { name: "a frame of blank rows has an empty input line", frame: "   \n\t\n\n", line: "" },
    { name: "one row is the whole input line", frame: "> hello\n", line: "> hello" },
    { name: "trailing spaces on a row are dropped", frame: "> hello   \n", line: "> hello" },
    { name: "leading spaces on a row are kept", frame: "   > hello\n", line: "   > hello" },
    {
      name: "blank rows between rows are dropped and the rest joined by a newline",
      frame: "first\n\n   \nsecond\n",
      line: "first\nsecond",
    },
    { name: "a carriage return at a row's end is trimmed", frame: "> hi\r\n", line: "> hi" },
  ];

  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(readInputLine(row.frame, { readCells: drawn(row.frame), box: undefined })).toBe(row.line);
    });
  }
});

describe("reading Claude Code's input box", () => {
  const boxFrames = claudeFrames.filter((frame) => frame.includes("\n❯"));

  test("a box that shows its placeholder reads empty, whatever is drawn around it", () => {
    const placeholderFrames = boxFrames.filter((frame) => frame.includes(PLACEHOLDER));
    expect(placeholderFrames.length).toBeGreaterThan(0);
    for (const frame of placeholderFrames) {
      expect(isInputEmpty(readClaudeBox(frame, drawn(frame, PLACEHOLDER)))).toBe(true);
    }
  });

  test("a box holding typed text reads that text and nothing around it", () => {
    for (const frame of boxFrames.filter((candidate) => !candidate.includes(PLACEHOLDER))) {
      const line = readClaudeBox(frame, drawn(frame));
      expect(isInputEmpty(line)).toBe(false);
      expect(squeezed(TYPED).startsWith(squeezed(line))).toBe(true);
    }
  });

  test("text wrapped onto the box's second row is still seen as the text that was pasted", () => {
    const wrapped = boxFrames.find((frame) => frame.includes("\n  rows change, then rerun parity\n"));
    expect(wrapped).toBeDefined();
    const line = readClaudeBox(wrapped ?? "", drawn(wrapped ?? ""));
    expect(line).toBe(
      "Refactor the screen model so the hash is computed natively and only when\nrows change, then rerun parity",
    );
    expect(hasEchoed(line, { text: TYPED })).toBe(true);
  });

  test("an empty box with no placeholder reads empty", () => {
    const frame = `banner\n${RULE}\n❯\n${RULE}\n  status\n`;
    expect(readClaudeBox(frame, drawn(frame))).toBe("");
  });

  test("the lowest box on the screen is the live one", () => {
    const frame = `${RULE}\n❯ an older box\n${RULE}\n${RULE}\n❯\u00a0hello\n${RULE}\n  status\n`;
    expect(readClaudeBox(frame, drawn(frame))).toBe("hello");
  });

  test("a box with no rule under it returns unavailable rather than falling back to the whole frame", () => {
    const frame = `banner\n${RULE}\n❯ hello\n  status\n`;
    const line = readClaudeBox(frame, drawn(frame));
    expect(line).toBe(INPUT_UNAVAILABLE);
    expect(isInputEmpty(line)).toBe(false);
    expect(hasEchoed(line, { text: "hello" })).toBe(false);
  });

  test("a selector inside a permission or trust dialog never falls back to reading the dialog as input", () => {
    const trustPrompt = `${RULE}\n Accessing workspace:\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n`;
    const line = readClaudeBox(trustPrompt, drawn(trustPrompt));
    expect(line).toBe(INPUT_UNAVAILABLE);
    expect(isInputEmpty(line)).toBe(false);
    expect(hasEchoed(line, { text: "Yes" })).toBe(false);
    expect(hasEchoed(line, { text: "1" })).toBe(false);
    expect(hasEchoed(line, { text: "No, exit", echoPattern: ANY_LINE })).toBe(false);
  });
});

describe("reading a seat whose harness draws another box, a composer, or none", () => {
  test("a seat with no box or composer is read whole, even when its frame draws one", () => {
    const frame = `banner\n${RULE}\n❯ hello\n${RULE}\n  status\n`;
    expect(readInputLine(frame, { readCells: drawn(frame), box: undefined })).toBe(
      `banner\n${RULE}\n❯ hello\n${RULE}\n  status`,
    );
  });

  test("a box is read by its own rule, prompt and indent", () => {
    const box: InputBox = { ruleGlyph: "═", prompt: ">>", indent: 3, placeholder: undefined };
    const frame = `banner\n${DOUBLE_RULE}\n>> first row\n   second row\n${DOUBLE_RULE}\nstatus\n`;
    expect(readInputLine(frame, { readCells: drawn(frame), box })).toBe("first row\nsecond row");
  });

  test("a box with no placeholder reads text in any shape as input", () => {
    const box: InputBox = { ruleGlyph: "═", prompt: ">>", indent: 3, placeholder: undefined };
    const frame = `${DOUBLE_RULE}\n>> Try "this"\n${DOUBLE_RULE}\n`;
    expect(readInputLine(frame, { readCells: drawn(frame, 'Try "this"'), box })).toBe('Try "this"');
  });

  test("another harness's box is not taken for this one's and returns unavailable", () => {
    const frame = `banner\n${RULE}\n❯ hello\n${RULE}\n`;
    const box: InputBox = { ruleGlyph: "═", prompt: ">>", indent: 3, placeholder: undefined };
    expect(readInputLine(frame, { readCells: drawn(frame), box })).toBe(INPUT_UNAVAILABLE);
  });
});

describe("telling Claude Code's placeholder from text typed in its shape", () => {
  const placeholderFrame = claudeFrames.find((frame) => frame.includes(`\n❯\u00a0${PLACEHOLDER}\n`)) ?? "";
  const typedLikePlaceholder = 'Try "another command"';
  const typedFrame = placeholderFrame.replace(PLACEHOLDER, typedLikePlaceholder);

  test("the recorded placeholder, drawn dim, reads as an empty box", () => {
    expect(placeholderFrame).not.toBe("");
    expect(readClaudeBox(placeholderFrame, drawn(placeholderFrame, PLACEHOLDER))).toBe("");
  });

  test("text typed in the placeholder's shape is read as the text it is, and its paste is seen echoed", () => {
    const line = readClaudeBox(typedFrame, drawn(typedFrame));
    expect(line).toBe(typedLikePlaceholder);
    expect(hasEchoed(line, { text: typedLikePlaceholder })).toBe(true);
  });

  test("the placeholder's very words, typed at normal intensity, are input", () => {
    expect(readClaudeBox(placeholderFrame, drawn(placeholderFrame))).toBe(PLACEHOLDER);
  });

  test("a box that is dim in part holds typed text, not the placeholder", () => {
    expect(readClaudeBox(typedFrame, drawn(typedFrame, 'Try "another'))).toBe(typedLikePlaceholder);
  });

  test("placeholder-shaped text in a frame whose cells cannot be read is taken as input", () => {
    expect(readClaudeBox(placeholderFrame, noCells)).toBe(PLACEHOLDER);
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

  test("the placeholder drawn dim after the prompt's three columns reads as an empty box", () => {
    expect(readInputLine(frame, { readCells: drawn(frame, PLACEHOLDER), box: WidePromptBox })).toBe("");
  });

  test("the same words typed at normal intensity are input", () => {
    expect(readInputLine(frame, { readCells: drawn(frame), box: WidePromptBox })).toBe(PLACEHOLDER);
  });

  test("cells that do not spell the prompt where the frame shows it are never taken for the placeholder", () => {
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

  test("text holding the bracketed-paste end marker is caught, other escapes are not", () => {
    const esc = "\u001b";
    const del = "\u007f";
    const nul = "\u0000";
    const can = "\u0018";
    expect(hasPasteEndMarker(`before${PASTE_END}after`)).toBe(true);
    expect(hasPasteEndMarker(`before${PASTE_END_C1}after`)).toBe(true);
    expect(hasPasteEndMarker(`before${PASTE_END_ZERO}after`)).toBe(true);
    expect(hasPasteEndMarker(`before${PASTE_END_C1_ZERO}after`)).toBe(true);
    expect(hasPasteEndMarker(`embedded del ${esc}[${del}201~`)).toBe(true);
    expect(hasPasteEndMarker(`embedded nul ${esc}[2${nul}01~`)).toBe(true);
    expect(hasPasteEndMarker(`embedded non-ascii ${esc}\u200b[201\u00a0~`)).toBe(true);
    expect(hasPasteEndMarker(`subparams ${esc}[201;1~`)).toBe(true);
    expect(hasPasteEndMarker(`colon subparams ${esc}[201:0~`)).toBe(true);
    expect(hasPasteEndMarker(`cancelled ${esc}[${can}201~`)).toBe(false);
    expect(hasPasteEndMarker("\u001b[200~ only the start")).toBe(false);
    expect(hasPasteEndMarker("plain text")).toBe(false);
  });
});
