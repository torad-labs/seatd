import { cellSafe, headOfCells } from "./cells.policy.ts";
import { glyphsOf } from "./glyphs.policy.ts";
import type { Look } from "./look.policy.ts";
import type { Line, Piece, Tone, TonedText } from "./rich-line.types.ts";

/** The SGR parameters each tone is drawn with, where color is on. */
const TONE_SGR: Readonly<Record<Tone, string>> = {
  heading: "1;36",
  name: "1",
  label: "2",
  good: "32",
  warn: "33",
  bad: "31",
  dim: "2",
  accent: "36",
};

const ESC = "\u001b";
const RESET = `${ESC}[0m`;

/** One piece as the stream prints it: its safe text, in its tone's color where color is on. */
function paintPiece(piece: Piece, look: Look): string {
  const { text, tone } = partsOf(piece);
  const safe = cellSafe(text);
  if (!look.isColor || tone === undefined || safe === "") {
    return safe;
  }
  return `${ESC}[${TONE_SGR[tone]}m${safe}${RESET}`;
}

/** Text in a tone, or plain text where there is none. */
export function pieceIn(tone: Tone | undefined, text: string): Piece {
  if (tone === undefined) {
    return text;
  }
  return { text, tone };
}

/** A piece in the shape the paint reads: its text, and its tone or none. */
export function partsOf(piece: Piece): { readonly text: string; readonly tone: Tone | undefined } {
  if (typeof piece === "string") {
    return { text: piece, tone: undefined };
  }
  return piece;
}

/** Text in a tone. */
export function toned(tone: Tone, text: string): TonedText {
  return { text, tone };
}

/** The line's text with no tone: what it reads as. */
export function plainText(line: Line): string {
  return line.map((piece) => cellSafe(partsOf(piece).text)).join("");
}

/** The cells the line takes. */
export function lineCells(line: Line): number {
  return Bun.stringWidth(plainText(line));
}

/**
 * The line's pieces cut at `cells` cells, the piece that crosses the edge ending in the ellipsis, so the
 * line never takes more of the terminal than it has.
 */
export function cutLine(line: Line, input: { readonly cells: number; readonly ellipsis: string }): Line {
  if (lineCells(line) <= input.cells) {
    return line;
  }
  const room = input.cells - Bun.stringWidth(input.ellipsis);
  if (room < 0) {
    return [headOfCells(input.ellipsis, input.cells)];
  }
  const cut: Piece[] = [];
  let used = 0;
  for (const piece of line) {
    const { text, tone } = partsOf(piece);
    const width = Bun.stringWidth(cellSafe(text));
    if (used + width > room) {
      cut.push(pieceIn(tone, `${headOfCells(text, room - used)}${input.ellipsis}`));
      break;
    }
    cut.push(piece);
    used += width;
  }
  return cut;
}

/**
 * One line as the stream prints it: each piece's text escaped as every line `seatd` prints is, the line
 * cut to the look's width with an ellipsis, and each tone drawn in its color where color is on.
 */
export function paint(line: Line, look: Look): string {
  let drawn = line;
  if (look.width !== undefined) {
    drawn = cutLine(line, { cells: look.width, ellipsis: glyphsOf(look).ellipsis });
  }
  return drawn.map((piece) => paintPiece(piece, look)).join("");
}
