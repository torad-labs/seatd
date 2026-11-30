import { describe, expect, test } from "bun:test";
import { hasEchoed, INPUT_UNAVAILABLE } from "./input-line.policy.ts";

function echoVerdict(isEcho: boolean): "is" | "is not" {
  if (isEcho) {
    return "is";
  }
  return "is not";
}

describe("seeing the pasted text on the input line", () => {
  const echoes: readonly {
    readonly line: string;
    readonly text: string;
    readonly isEcho: boolean;
  }[] = [
    { line: "> hello world", text: "hello world", isEcho: true },
    { line: "> hello", text: "hello world", isEcho: false },
    { line: "first\nsecond", text: "first\nsecond", isEcho: true },
    { line: "", text: "x", isEcho: false },
    {
      line: "a long line wrapped where\nthe TUI chose",
      text: "a long line wrapped where the TUI chose",
      isEcho: true,
    },
    { line: "a word bro\nken mid-word", text: "a word broken mid-word", isEcho: true },
    { line: "> hello", text: "   ", isEcho: false },
    // A box that holds fewer rows than the text takes shows the text's last rows and nothing else.
    {
      line: "wrapped where\nthe TUI chose",
      text: "a long line wrapped where the TUI chose",
      isEcho: true,
    },
    {
      line: "ne wrap\nped where\nthe TUI chose",
      text: "a long line wrapped where the TUI chose",
      isEcho: true,
    },
    { line: "second\nthird", text: "first\nsecond\nthird", isEcho: true },
    // One row that ends the text is no echo: a box that scrolled past its text's start is full.
    { line: "the TUI chose", text: "a long line wrapped where the TUI chose", isEcho: false },
    { line: "e", text: "a long line wrapped where the TUI chose", isEcho: false },
    // Rows that are not the text's end are no echo: its start, its middle, its end with more after it.
    { line: "a long line\nwrapped where", text: "a long line wrapped where the TUI chose", isEcho: false },
    { line: "long line\nwrapped where the", text: "a long line wrapped where the TUI chose", isEcho: false },
    {
      line: "wrapped where\nthe TUI chose\nand typed after",
      text: "a long line wrapped where the TUI chose",
      isEcho: false,
    },
    { line: "another line\nthe TUI chose", text: "a long line wrapped where the TUI chose", isEcho: false },
    // Rows that end the text and also stand earlier in it are no echo: a paste cut short shows the same rows.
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
    // Whole-screen dialogs never match text embedded earlier in the screen, nor does INPUT_UNAVAILABLE.
    { line: "Allow Bash?\n1. Yes\n2. No", text: "1", isEcho: false },
    { line: "Allow Bash?\n1. Yes\n2. No", text: "Yes", isEcho: false },
    { line: INPUT_UNAVAILABLE, text: "Yes", isEcho: false },
    { line: INPUT_UNAVAILABLE, text: INPUT_UNAVAILABLE, isEcho: false },
  ];

  for (const row of echoes) {
    const verdict = echoVerdict(row.isEcho);
    test(`${JSON.stringify(row.text)} ${verdict} echoed on ${JSON.stringify(row.line)}`, () => {
      expect(hasEchoed(row.line, { text: row.text })).toBe(row.isEcho);
    });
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

function unspaced(text: string): string {
  return text.replaceAll(/\s+/gu, "");
}

/** How many rows of the start of `text`, cut at `cut`, a box may show and have it taken for the whole text. */
function rowsTakenForWhole(text: string, cut: number): number[] {
  const taken = text.slice(0, cut);
  // A cut that loses only white space loses nothing a box draws.
  if (unspaced(taken) === unspaced(text)) {
    return [];
  }
  const rows = Array.from({ length: MOST_ROWS }, (_, at) => at + 1);
  return rows.filter((shown) => hasEchoed(lastRows(taken, shown), { text }));
}

/** Every cut of `text` that some box would take for the whole text, each said with the rows that box shows. */
function cutsTakenForWhole(text: string): string[] {
  const cuts = Array.from({ length: text.length - 1 }, (_, at) => at + 1);
  return cuts.flatMap((cut) =>
    rowsTakenForWhole(text, cut).map((rows) => `cut at ${cut}, ${rows} rows shown`),
  );
}

describe("a paste the seat took only the start of", () => {
  const saidOnce = `host: ${Array.from({ length: WORDS }, (_, at) => `word-${at + 1}`).join(" ")}`;
  const linesAlike = `host: ${"keep this line ".repeat(TIMES)}`;
  const linesAlikeWithAnEnd = `${linesAlike}the end`;
  const texts: readonly { readonly name: string; readonly text: string }[] = [
    { name: "words said once", text: saidOnce },
    { name: "one line said fifty times", text: linesAlike },
    { name: "one line said fifty times with an end of its own", text: linesAlikeWithAnEnd },
    { name: "three lines alike", text: "repeat\nrepeat\nrepeat" },
    {
      name: "a card's block",
      text: `<card>\n${"A line of the card. ".repeat(CARD_LINES)}\n</card>\nhis words`,
    },
  ];

  for (const { name, text } of texts) {
    test(`is never seen echoed, cut at any place and with any rows of it shown: ${name}`, () => {
      expect(cutsTakenForWhole(text)).toEqual([]);
    });
  }

  test("a long text whose last rows stand nowhere else in it is seen echoed by them once it is whole", () => {
    expect(hasEchoed(lastRows(saidOnce, BOX_ROWS), { text: saidOnce })).toBe(true);
    expect(hasEchoed(lastRows(linesAlikeWithAnEnd, BOX_ROWS), { text: linesAlikeWithAnEnd })).toBe(true);
  });

  test("a long text that says its last rows earlier too is not seen echoed by them, whole or not", () => {
    expect(hasEchoed(lastRows(linesAlike, BOX_ROWS), { text: linesAlike })).toBe(false);
  });
});
