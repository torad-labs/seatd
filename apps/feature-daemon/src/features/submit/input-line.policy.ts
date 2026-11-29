import type { InputBox, InputComposer } from "#kernel/input-box.ts";
import { hasPasteEndMarker as kernelHasPasteEndMarker } from "#kernel/paste-end-marker.ts";
import { readComposer } from "./composer-line.policy.ts";
import { cellsSpelling, countDimGlyphs } from "./input-cells.policy.ts";
import type { InputCell, InputCells, InputLine } from "./submit.types.ts";

const WHITESPACE = /\s+/gu;
/** The spaces a box's prompt is drawn with: a space or a no-break space. */
const PROMPT_GAPS: readonly string[] = [" ", " "];

interface InputLineOptions {
  readCells(): InputCells;
  readonly box: InputBox | undefined;
  readonly composer?: InputComposer | undefined;
}

interface InputBoxReading {
  readCells(): InputCells;
  readonly box: InputBox;
}

function withoutPrompt(row: string, prompt: string): string {
  const rest = row.slice(prompt.length);
  if (PROMPT_GAPS.some((gap) => rest.startsWith(gap))) {
    return rest.slice(1);
  }
  return rest;
}

function withoutIndent(row: string, indent: number): string {
  let cut = 0;
  while (cut < indent && row[cut] === " ") {
    cut += 1;
  }
  return row.slice(cut);
}

/**
 * The first row of a box starts with the prompt, and the rows under it with its indent. A box scrolled
 * past its text's start draws no prompt row: every row it shows takes the indent.
 */
function withoutLeader(
  row: string,
  index: number,
  reading: { readonly box: InputBox; readonly isScrolled: boolean },
): string {
  if (index === 0 && !reading.isScrolled) {
    return withoutPrompt(row, reading.box.prompt);
  }
  return withoutIndent(row, reading.box.indent);
}

/** A border described by profile data, falling back to a row of the rule glyph. */
function isRule(row: string | undefined, box: InputBox): boolean {
  if (row === undefined || row.length === 0) {
    return false;
  }
  if (box.rulePattern !== undefined) {
    box.rulePattern.lastIndex = 0;
    return box.rulePattern.test(row);
  }
  return row.replaceAll(box.ruleGlyph, "").length === 0;
}

/** The first row starts with the prompt, which is drawn at normal intensity. */
function cellsAfterPrompt(
  drawn: readonly InputCell[],
  isFirstRow: boolean,
  promptCells: number,
): readonly InputCell[] {
  if (isFirstRow) {
    return drawn.slice(promptCells);
  }
  return drawn;
}

/**
 * Every glyph after the prompt, from the box's first row up to its bottom rule, is drawn dim, but for
 * the cursor a harness draws itself, inverse over the first (`countDimGlyphs`). A harness draws its
 * placeholder with SGR 2 and what is typed at normal intensity. Cells that are not
 * there are not dim, so a frame whose cells cannot be read, or do not spell the prompt where the
 * frame shows it, never has its text taken for the placeholder.
 */
function isDrawnDim(
  cells: InputCells,
  rows: { readonly first: number; readonly end: number; readonly prompt: string },
): boolean {
  const promptCells = cellsSpelling(cells[rows.first] ?? [], rows.prompt);
  if (promptCells === undefined) {
    return false;
  }
  let glyphs = 0;
  for (let row = rows.first; row < rows.end; row += 1) {
    const drawn = cells[row];
    if (drawn === undefined) {
      return false;
    }
    const isFirstRow = row === rows.first;
    const rowGlyphs = countDimGlyphs(cellsAfterPrompt(drawn, isFirstRow, promptCells), {
      isAtStart: isFirstRow,
    });
    if (rowGlyphs === undefined) {
      return false;
    }
    glyphs += rowGlyphs;
  }
  return glyphs > 0;
}

/**
 * Reads the box whose top rule is row `top`: undefined when its bottom rule is not drawn. A scrolled box
 * holds more text than it shows, so it is never the empty box's placeholder or a suggestion.
 */
function readBoxFrom(
  rows: readonly string[],
  top: number,
  reading: InputBoxReading & { readonly isScrolled: boolean },
): InputLine | undefined {
  const { box, readCells } = reading;
  const bottom = bottomRuleOf(rows, top, box);
  if (bottom === -1) {
    return undefined;
  }
  const content = rows
    .slice(top + 1, bottom)
    .map((row, index) => withoutLeader(row, index, reading))
    .join("\n")
    .trim();
  if (reading.isScrolled) {
    return content;
  }
  const isPlaceholder =
    box.placeholder?.test(content) === true &&
    (box.placeholderStyle === "pattern" ||
      isDrawnDim(readCells(), { first: top + 1, end: bottom, prompt: box.prompt }));
  const isSuggestion =
    box.suggestion?.test(content) === true &&
    isDrawnDim(readCells(), { first: top + 1, end: bottom, prompt: box.prompt });
  if (isPlaceholder || isSuggestion) {
    return "";
  }
  return content;
}

/**
 * The top rule of a box scrolled past its text's start. The first row it shows may be a blank line of the
 * text; its first row of text takes the box's indent.
 */
function isScrolledTop(rows: readonly string[], top: number, box: InputBox): boolean {
  const { scrolledRule } = box;
  if (scrolledRule === undefined || !isRule(rows[top], box)) {
    return false;
  }
  scrolledRule.lastIndex = 0;
  if (!scrolledRule.test(rows[top] ?? "")) {
    return false;
  }
  const first = rows.slice(top + 1).find((row) => row.trim().length > 0);
  return first !== undefined && !isRule(first, box) && first.startsWith(" ".repeat(box.indent));
}

/** The row of the rule under a box whose top rule is row `top`, or -1 when it is not drawn. */
function bottomRuleOf(rows: readonly string[], top: number, box: InputBox): number {
  return rows.findIndex((row, index) => index > top + 1 && isRule(row, box));
}

/** The top rule of the live input box, the lowest one on the screen, and whether it is scrolled; undefined when none is. */
function liveBoxTopOf(
  rows: readonly string[],
  box: InputBox,
): { readonly top: number; readonly isScrolled: boolean } | undefined {
  for (let top = rows.length - 2; top >= 0; top -= 1) {
    if (isRule(rows[top], box) && rows[top + 1]?.startsWith(box.prompt) === true) {
      return { top, isScrolled: false };
    }
    if (isScrolledTop(rows, top, box)) {
      return { top, isScrolled: true };
    }
  }
  return undefined;
}

/** The live input box is the lowest one on the screen; undefined when no whole box is drawn. */
function readInputBox(rows: readonly string[], reading: InputBoxReading): InputLine | undefined {
  const live = liveBoxTopOf(rows, reading.box);
  if (live === undefined) {
    return undefined;
  }
  return readBoxFrom(rows, live.top, { ...reading, isScrolled: live.isScrolled });
}

function withoutWhitespace(text: string): string {
  return text.replaceAll(WHITESPACE, "");
}

/**
 * The input region shows the text's last rows and nothing else. An input box holds only so many rows,
 * and text longer than that is drawn scrolled to its end, where a paste leaves the cursor: Claude Code
 * 2.1.323 at 80 columns draws seven rows, so of a 620-character paste it shows the last seven and never
 * the start (measured November 13, 2026). 2.1.326 draws them without the prompt, under a top rule that
 * counts the rows above, which the profile's `scrolledRule` names (seen November 16, 2026).
 *
 * What is shown must stand in the text once, at its end. A paste the seat took only the start of shows
 * the end of that start, and where the text says the same thing again later, as lines alike do, those
 * rows are an end of the whole text too. Rows that stand earlier in the text as well cannot tell the
 * two apart, so they are no echo, and such a text stays unsent rather than counted sent when part of
 * it never arrived. The region must also show several rows: a box that scrolled past its text's start
 * is full, and one row that happens to end the text is not the paste seen.
 */
function showsTextEnd(line: InputLine, wanted: string): boolean {
  if (!line.includes("\n")) {
    return false;
  }
  const shown = withoutWhitespace(line);
  return shown.length > 0 && wanted.endsWith(shown) && wanted.indexOf(shown) === wanted.length - shown.length;
}

/** The canonical 7-bit bracketed-paste end marker. Text holding 7-bit/8-bit CSI 0*201~ would leave paste mode early. */
export const PASTE_END_MARKER = "\u001b[201~";

/**
 * Whether a frame draws the whole input box `box` describes, both its rules around the prompt: the seat's
 * program is up and showing its input. A program that has just started draws none yet, and neither does a
 * frame its banner or a full-screen view fills.
 */
export function showsInputBox(frame: string, box: InputBox): boolean {
  const rows = frame.split("\n").map((row) => row.trimEnd());
  const live = liveBoxTopOf(rows, box);
  return live !== undefined && bottomRuleOf(rows, live.top, box) !== -1;
}

/** Whether the live input box is drawn scrolled past the start of its text, so what it shows is only the end. */
export function isInputBoxScrolled(frame: string, box: InputBox): boolean {
  const rows = frame.split("\n").map((row) => row.trimEnd());
  return liveBoxTopOf(rows, box)?.isScrolled === true;
}

/**
 * The input region of a frame. When the seat's harness draws an input box, it is the text inside the
 * box, the rows between the two rules around its prompt, with the prompt, the indent and the empty
 * box's placeholder left out. The banner, the notices and the status rows around the box are not
 * input, and reading them too would keep a cleared box from ever reading empty. A harness that draws
 * no box may mark its composer in its screen-state rules instead, with a named `input` capture: then
 * the input is the capture of the lowest match, and the empty composer's placeholder, drawn dim, reads
 * empty. A frame with neither, or a seat whose harness describes neither, is read whole, every row
 * right-trimmed and the empty ones dropped, as the legacy reads every frame
 * (`submit/ClosedLoop.kt:40-45`), so a TUI that draws only its input line is read as before.
 *
 * `readCells` gives the same frame's cells. They are read only when the box or composer holds text
 * shaped like the placeholder, to see whether it is drawn dim, so the reader costs a cell snapshot only then.
 */
export function readInputLine(frame: string, options: InputLineOptions): InputLine {
  const rows = frame.split("\n").map((row) => row.trimEnd());
  const { box } = options;
  if (box !== undefined) {
    const boxed = readInputBox(rows, { box, readCells: options.readCells });
    if (boxed !== undefined) {
      return boxed;
    }
  }
  const { composer } = options;
  if (composer !== undefined) {
    const composed = readComposer(rows, { composer, readCells: options.readCells });
    if (composed !== undefined) {
      return composed;
    }
  }
  return rows.filter((row) => row.length > 0).join("\n");
}

export function isInputEmpty(line: InputLine): boolean {
  return line.length === 0;
}

/**
 * The pasted text shows in the input region (`ClosedLoop.kt:147`): all of it, or its last rows alone when
 * the region holds fewer rows than the text takes. Whitespace is left out on both sides: a TUI wraps a
 * long line where it likes and drops the space it wraps at, so a message longer than one row is never
 * shown as it was sent. Text that is nothing but whitespace cannot be seen at all.
 */
export function hasEchoed(
  line: InputLine,
  options: { readonly text: string; readonly echoPattern?: RegExp | undefined },
): boolean {
  const wanted = withoutWhitespace(options.text);
  if (wanted.length === 0) {
    return false;
  }
  if (withoutWhitespace(line).includes(wanted) || showsTextEnd(line, wanted)) {
    return true;
  }
  const { echoPattern } = options;
  if (echoPattern === undefined) {
    return false;
  }
  echoPattern.lastIndex = 0;
  return echoPattern.test(line);
}

export function hasPasteEndMarker(text: string): boolean {
  return kernelHasPasteEndMarker(text);
}
