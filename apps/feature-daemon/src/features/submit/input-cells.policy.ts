import type { InputCell } from "./submit.types.ts";

/** What a cell shows. One a program erased, as Codex does the gap after its prompt, has no text and shows a space. */
function shownIn(cell: InputCell): string {
  if (cell.chars === "" && cell.width === 1) {
    return " ";
  }
  return cell.chars;
}

/**
 * The cells `text` is drawn in at the start of a row: as many as it takes for their text to spell it.
 * A wide glyph takes two columns, the second a continuation cell with no text, so the text's code
 * points do not count its cells. Undefined when the row's cells do not spell it.
 */
export function cellsSpelling(cells: readonly InputCell[], text: string): number | undefined {
  if (text.length === 0) {
    return 0;
  }
  let spelled = "";
  for (const [index, cell] of cells.entries()) {
    spelled += shownIn(cell);
    if (spelled === text) {
      return index + 1;
    }
    if (!text.startsWith(spelled)) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * How many glyphs the cells draw dim, or undefined when one of them is not drawn dim. With `isAtStart`
 * the cells open the input, where the cursor of an empty one stands: a program that draws its own
 * cursor, as Claude Code 2.1.328 does, draws the glyph under it inverse instead of dim, so the first
 * glyph may be inverse and is not counted. It is the cursor's cell, not the text's style, and text typed
 * at normal intensity still shows in every glyph after it.
 */
export function countDimGlyphs(
  cells: readonly InputCell[],
  options: { readonly isAtStart: boolean } = { isAtStart: false },
): number | undefined {
  let glyphs = 0;
  let isFirst = options.isAtStart;
  for (const cell of cells) {
    if (cell.chars.trim().length > 0) {
      const isCursor = isFirst && cell.style.isInverse;
      isFirst = false;
      if (cell.style.isDim) {
        glyphs += 1;
      } else if (!isCursor) {
        return undefined;
      }
    }
  }
  return glyphs;
}
