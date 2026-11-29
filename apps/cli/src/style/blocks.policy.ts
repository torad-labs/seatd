import { padToCells } from "./cells.policy.ts";
import { glyphsOf } from "./glyphs.policy.ts";
import type { Look } from "./look.policy.ts";
import { cutLine, lineCells, toned } from "./paint.policy.ts";
import type { Block, Line, Piece, TonedText } from "./rich-line.types.ts";

/** The cells a frame adds around its content: a border and a space on each side. */
const FRAME_CELLS = 4;

/** The cells the widest line of the block takes. */
function blockCells(block: Block): number {
  return Math.max(0, ...block.map(lineCells));
}

/** The line padded with spaces to `cells` cells. */
function padLine(line: Line, cells: number): Line {
  const room = cells - lineCells(line);
  if (room <= 0) {
    return line;
  }
  return [...line, " ".repeat(room)];
}

/** One cell of a table: a piece, or a line of pieces drawn together, as a bar is. */
type TableCell = Piece | Line;

function isPiece(cell: TableCell): cell is Piece {
  return typeof cell === "string" || !Array.isArray(cell);
}

function cellLine(cell: TableCell | undefined): Line {
  if (cell === undefined) {
    return [];
  }
  if (isPiece(cell)) {
    return [cell];
  }
  return cell;
}

/**
 * Labelled rows whose values all begin at one column: each label padded to the widest, then two spaces.
 * A row with no value is its label alone.
 */
export function fieldLines(fields: readonly Field[], indent = ""): Block {
  const width = Math.max(0, ...fields.map((field) => Bun.stringWidth(field.label)));
  return fields.map((field): Line => {
    if (field.value.length === 0) {
      return [indent, toned("label", field.label)];
    }
    return [indent, toned("label", padToCells(field.label, width)), "  ", ...field.value];
  });
}

/** The cells a frame's content may take: the content's own width, within what the look's width leaves. */
export function frameInnerCells(input: { readonly look: Look; readonly content: number }): number {
  return Math.min(input.content, frameRoom(input.look) ?? input.content);
}

/** The room a frame leaves for its content when the content may be as wide as it likes. */
export function frameRoom(look: Look): number | undefined {
  if (look.width === undefined) {
    return undefined;
  }
  return Math.max(1, look.width - FRAME_CELLS);
}

/**
 * The block in a frame with the title on its top edge. The frame is as wide as its content, or as the
 * look's width allows; a line wider than that is cut with an ellipsis, so no border is pushed off.
 */
export function panel(input: { readonly title: Line; readonly body: Block; readonly look: Look }): Block {
  const { title, body, look } = input;
  const glyphs = glyphsOf(look);
  const { frame } = glyphs;
  const titleCells = lineCells(title) + 2;
  const inner = frameInnerCells({ look, content: Math.max(blockCells(body), titleCells) });
  const edge = (text: string): TonedText => toned("dim", text);
  const cutTitle = cutLine(title, { cells: Math.max(0, inner - 2), ellipsis: glyphs.ellipsis });
  const titleRun = lineCells(cutTitle) + 2;
  const top: Line = [
    edge(`${frame.topLeft}${frame.horizontal}`),
    " ",
    ...cutTitle,
    " ",
    edge(`${frame.horizontal.repeat(Math.max(0, inner - titleRun + 1))}${frame.topRight}`),
  ];
  const rows = body.map(
    (line): Line => [
      edge(frame.vertical),
      " ",
      ...padLine(cutLine(line, { cells: inner, ellipsis: glyphs.ellipsis }), inner),
      " ",
      edge(frame.vertical),
    ],
  );
  const bottom: Line = [edge(`${frame.bottomLeft}${frame.horizontal.repeat(inner + 2)}${frame.bottomRight}`)];
  return [top, ...rows, bottom];
}

/** A line that starts with a check mark, for what was done, or a cross, for what was refused or failed. */
export function markLine(input: {
  readonly look: Look;
  readonly isDone: boolean;
  readonly text: Line;
}): Line {
  const glyphs = glyphsOf(input.look);
  if (input.isDone) {
    return [toned("good", glyphs.check), " ", ...input.text];
  }
  return [toned("bad", glyphs.cross), " ", ...input.text];
}

/** A heading on a line of its own. */
export function headingLine(text: string): Line {
  return [toned("heading", text)];
}

/**
 * Rows of cells whose columns line up: each cell but the last padded to its column's widest, two spaces
 * between. A head row, when given, is drawn as headings.
 */
export function tableLines(input: {
  readonly head?: readonly string[];
  readonly rows: readonly (readonly TableCell[])[];
  readonly indent?: string;
}): Block {
  const head: (readonly TableCell[])[] = [];
  if (input.head !== undefined) {
    head.push(input.head.map((cell) => toned("heading", cell)));
  }
  const all = [...head, ...input.rows];
  const columns = Math.max(0, ...all.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, index) =>
    Math.max(0, ...all.map((row) => lineCells(cellLine(row[index])))),
  );
  return all.map((row): Line => {
    const line: Piece[] = [input.indent ?? ""];
    row.forEach((cell, index) => {
      if (index > 0) {
        line.push("  ");
      }
      if (index === row.length - 1) {
        line.push(...cellLine(cell));
      } else {
        line.push(...padLine(cellLine(cell), widths[index] ?? 0));
      }
    });
    return line;
  });
}

/** A label and its value, as a row of aligned fields shows them. */
export interface Field {
  readonly label: string;
  readonly value: Line;
}

export type { TableCell };
