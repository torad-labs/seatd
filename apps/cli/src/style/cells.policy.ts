import { escapeControls } from "../cli/terminal-safe.policy.ts";

/** A tab or a line break, which a view's one-line cell counts would not see as cells. */
const BREAKS = /[\t\n]/gu;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Breaks a word wider than the line into pieces that fit it. */
function splitWord(word: string, cells: number): string[] {
  const pieces: string[] = [];
  let rest = word;
  while (Bun.stringWidth(rest) > cells) {
    const head = headOfCells(rest, cells);
    if (head === "") {
      break;
    }
    pieces.push(head);
    rest = rest.slice(head.length);
  }
  pieces.push(rest);
  return pieces;
}

/** The line so far with the word after it, a space between them unless the line is empty. */
function joinWord(line: string, word: string): string {
  if (line === "") {
    return word;
  }
  return `${line} ${word}`;
}

/**
 * Text as a styled view holds it: every control character escaped as `terminal-safe.policy.ts` escapes
 * it, so nothing a seat wrote reaches the terminal as a sequence, and a tab or a line break as one space,
 * since a view's line is one line whose cells are counted. Text that is already safe comes back as it is.
 */
export function cellSafe(text: string): string {
  return escapeControls(text).replace(BREAKS, " ");
}

/** The terminal cells the text takes once it is safe: a wide character two, a combining mark none. */
export function cellsOf(text: string): number {
  return Bun.stringWidth(cellSafe(text));
}

/** The safe text's characters as a terminal draws them: a letter with its combining marks is one. */
export function clustersOf(text: string): string[] {
  return Array.from(graphemes.segment(cellSafe(text)), (segment) => segment.segment);
}

/** The longest start of the safe text that takes at most `cells` cells. */
export function headOfCells(text: string, cells: number): string {
  let head = "";
  let used = 0;
  for (const cluster of clustersOf(text)) {
    const width = Bun.stringWidth(cluster);
    if (used + width > cells) {
      break;
    }
    head += cluster;
    used += width;
  }
  return head;
}

/** The safe text padded with spaces to `cells` cells; text that is wider already is left as it is. */
export function padToCells(text: string, cells: number): string {
  const safe = cellSafe(text);
  return safe + " ".repeat(Math.max(0, cells - Bun.stringWidth(safe)));
}

/**
 * The safe text broken into lines of at most `cells` cells at its spaces, a word wider than a line broken
 * where it must. Without a width the text is one line.
 */
export function wrapToCells(text: string, cells: number | undefined): string[] {
  const safe = cellSafe(text);
  if (cells === undefined || cells <= 0 || Bun.stringWidth(safe) <= cells) {
    return [safe];
  }
  const words = safe
    .split(" ")
    .filter((part) => part !== "")
    .flatMap((part) => splitWord(part, cells));
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const joined = joinWord(line, word);
    if (Bun.stringWidth(joined) <= cells) {
      line = joined;
    } else {
      lines.push(line);
      line = word;
    }
  }
  lines.push(line);
  return lines;
}
