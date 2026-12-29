import { describe, expect, test } from "bun:test";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";
import { hasEchoed } from "./paste-echo.policy.ts";

interface Echo {
  readonly line: string;
  readonly text: string;
  readonly isEcho: boolean;
}

const LONG_LINE = "a long line wrapped where the TUI chose";

/** The whole text behind the prompt, wrapped once at each of its characters, inside a word among them. */
function everyWrapOf(text: string): Echo[] {
  return Array.from({ length: text.length + 1 }, (_, split) => ({
    line: `> ${text.slice(0, split)}\n${text.slice(split)}`,
    text,
    isEcho: true,
  }));
}

/** Every run of a box's rows: only two or more that reach the text's end are an echo, clipped mid-word or not. */
function everyWindowOf(text: string, rows: readonly string[]): Echo[] {
  const windows: Echo[] = [];
  for (let start = 0; start < rows.length; start += 1) {
    for (let end = start + 1; end <= rows.length; end += 1) {
      const isEcho = end === rows.length && end - start > 1;
      windows.push({ line: rows.slice(start, end).join("\n"), text, isEcho });
    }
  }
  return windows;
}

const whole: readonly Echo[] = [
  ...everyWrapOf("hello world\nsecond row"),
  { line: "> hello world", text: "hello world", isEcho: true },
  { line: "> hello", text: "hello world", isEcho: false },
  { line: "", text: "x", isEcho: false },
  { line: "> hello", text: "   ", isEcho: false },
];
const scrolled: readonly Echo[] = [
  ...everyWindowOf(LONG_LINE, ["a long li", "ne wrap", "ped where", "the TUI chose"]),
  { line: "e", text: LONG_LINE, isEcho: false },
  { line: "another line\nthe TUI chose", text: LONG_LINE, isEcho: false },
  { line: "wrapped where\nthe TUI chose\nand typed after", text: LONG_LINE, isEcho: false },
  // Rows that end the text and also stand earlier in it are no echo: a paste cut short shows the same rows.
  { line: "second\nthird", text: "first\nsecond\nthird", isEcho: true },
  { line: "second\nthird", text: "second third\nsecond\nthird", isEcho: false },
  { line: "repeat\nrepeat", text: "repeat\nrepeat\nrepeat", isEcho: false },
  {
    line: "this line keep\nthis line",
    text: "keep this line keep this line keep this line",
    isEcho: false,
  },
  {
    line: "this line keep\nthis line. End",
    text: "keep this line keep this line keep this line. End",
    isEcho: true,
  },
];
const unavailable: readonly Echo[] = [
  // Whole-screen dialogs never match text embedded earlier in the screen, nor does INPUT_UNAVAILABLE.
  { line: "Allow Bash?\n1. Yes\n2. No", text: "1", isEcho: false },
  { line: "Allow Bash?\n1. Yes\n2. No", text: "Yes", isEcho: false },
  { line: INPUT_UNAVAILABLE, text: "Yes", isEcho: false },
  { line: INPUT_UNAVAILABLE, text: INPUT_UNAVAILABLE, isEcho: false },
];

test("only a whole paste or a distinctive multiline suffix echoes; unavailable input and dialog selections never do", () => {
  for (const { line, text, isEcho } of [...whole, ...scrolled, ...unavailable]) {
    const label = JSON.stringify({ line, text });
    expect(hasEchoed(line, { text }), label).toBe(isEcho);
    expect(hasEchoed(line, { text: `${text} missing` }), label).toBe(false);
  }
});

const BOX_COLUMNS = 78;
/** The rows Claude Code's box draws at 80 columns, and the most a box is tried with here. */
const BOX_ROWS = 7;
const MOST_ROWS = 9;
const WORDS = 89;
const TIMES = 50;
const CARD_LINES = 30;

/** One row more of `line`'s words, wrapped at a word where a row is full, the space dropped. */
function wrapped(line: string): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of line.split(" ")) {
    if (row.length > 0 && row.length + 1 + word.length > BOX_COLUMNS) {
      rows.push(row);
      row = word;
    } else if (row.length === 0) {
      row = word;
    } else {
      row = `${row} ${word}`;
    }
  }
  rows.push(row);
  return rows;
}

/** The last `rows` rows of `text` as a box draws them. */
function lastRows(text: string, rows: number): string {
  return text.split("\n").flatMap(wrapped).slice(-rows).join("\n").trim();
}

/** Distinct input lines a partial paste can show. Taller boxes repeat the same rows,
 * and cutting only trailing whitespace does not lose any visible text. */
function partialInputs(text: string): Set<string> {
  const inputs = new Set<string>();
  const end = text.trimEnd().length;
  for (let cut = 1; cut < end; cut += 1) {
    const rows = text.slice(0, cut).split("\n").flatMap(wrapped);
    const heights = Math.min(rows.length, MOST_ROWS);
    for (let shown = 1; shown <= heights; shown += 1) {
      inputs.add(rows.slice(-shown).join("\n").trim());
    }
  }
  return inputs;
}

describe("a paste the seat took only the start of", () => {
  const saidOnce = `host: ${Array.from({ length: WORDS }, (_, at) => `word-${at + 1}`).join(" ")}`;
  const linesAlike = `host: ${"keep this line ".repeat(TIMES)}`;
  const linesAlikeWithAnEnd = `${linesAlike}the end`;
  test("no clipped prefix of a paste is accepted; a complete suffix must also be unambiguous", () => {
    const card = `<card>\n${"A line of the card. ".repeat(CARD_LINES)}\n</card>\nhis words`;
    const texts = [saidOnce, linesAlike, linesAlikeWithAnEnd, "repeat\nrepeat\nrepeat", card];
    for (const text of texts) {
      const inputs = partialInputs(text);
      expect(inputs.size).toBeGreaterThan(0);
      expect(
        [...inputs].filter((line) => hasEchoed(line, { text })),
        text.slice(-BOX_COLUMNS),
      ).toEqual([]);
    }
    const long = [saidOnce, linesAlike, linesAlikeWithAnEnd];
    expect(long.filter((text) => hasEchoed(lastRows(text, BOX_ROWS), { text }))).toEqual([
      saidOnce,
      linesAlikeWithAnEnd,
    ]);
  });
});
