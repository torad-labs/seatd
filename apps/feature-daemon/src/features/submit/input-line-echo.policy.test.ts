import { describe, expect, test } from "bun:test";
import { hasEchoed, INPUT_UNAVAILABLE } from "./input-line.policy.ts";

describe("seeing the pasted text on the input line", () => {
  test("the complete text survives a wrap at any character, including inside a word", () => {
    const text = "hello world\nsecond row";
    for (let split = 0; split <= text.length; split += 1) {
      const line = `> ${text.slice(0, split)}\n${text.slice(split)}`;
      expect({ line, echoed: hasEchoed(line, { text }) }).toEqual({ line, echoed: true });
    }
    expect(hasEchoed("> hello world", { text: "hello world" })).toBe(true);
    expect(hasEchoed("> hello", { text: "hello world" })).toBe(false);
  });

  test("only visible text in an available input can confirm a paste, never a dialog choice", () => {
    const dialog = "Allow Bash?\n1. Yes\n2. No";
    expect(hasEchoed("", { text: "x" })).toBe(false);
    expect(hasEchoed("> hello", { text: "   " })).toBe(false);
    expect(hasEchoed(dialog, { text: "1" })).toBe(false);
    expect(hasEchoed(dialog, { text: "Yes" })).toBe(false);
    expect(hasEchoed(INPUT_UNAVAILABLE, { text: INPUT_UNAVAILABLE })).toBe(false);
  });

  test("a scrolled box must show multiple rows through the end, even when clipped mid-word", () => {
    const text = "a long line wrapped where the TUI chose";
    const rows = ["a long li", "ne wrap", "ped where", "the TUI chose"];
    // Every contiguous window: only windows spanning at least two rows and reaching the end qualify.
    for (let start = 0; start < rows.length; start += 1) {
      for (let end = start + 1; end <= rows.length; end += 1) {
        const line = rows.slice(start, end).join("\n");
        const echoed = end === rows.length && end - start > 1;
        expect({ line, echoed: hasEchoed(line, { text }) }).toEqual({ line, echoed });
      }
    }
    expect(hasEchoed("another line\nthe TUI chose", { text })).toBe(false);
    expect(hasEchoed("wrapped where\nthe TUI chose\nand typed after", { text })).toBe(false);
  });

  test("a multi-line suffix must not also be a possible partial paste", () => {
    const line = "second\nthird";
    expect(hasEchoed(line, { text: "first\nsecond\nthird" })).toBe(true);
    expect(hasEchoed(line, { text: "second third\nsecond\nthird" })).toBe(false);
  });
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
