import type { WorkspaceWindow } from "@seatd/protocol/workspace.types";
import {
  type WorkspaceGeometry,
  workspaceGeometry,
  workspaceMinimum,
} from "@seatd/protocol/workspace-geometry";
import { clustersOf, headOfCells } from "../style/cells.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { partsOf, toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece, Tone } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";

/*
 * A window's split layout drawn as boxes that share their borders, scaled to a width. Where each pane and divider
 * sits is the workspace's own geometry (workspace-geometry.ts), the one the attached viewer lays its panes out
 * by, inside the diagram's outer border. Each pane is a box with its pane id, its seat and the seat's activity,
 * and each split's id sits on its divider. Each border cell keeps which of its sides a line leaves by, so where
 * lines meet, the junction is drawn from that alone.
 */

/** The sides a line can leave a cell by, in the order a junction's name lists them. */
const SIDES = ["up", "down", "left", "right"] as const;
type Side = (typeof SIDES)[number];
/** The row inside a pane's box each of its lines is on: its id, its seat, the seat's activity. */
const PANE_LINE = { id: 0, seat: 1, activity: 2 } as const;
/** How much of an id the diagram shows; the table after it shows each whole. */
const SHORT_ID = 8;
/** The space between a box's border and the text inside it, and around a divider's label. */
const PADDING = 1;
/** The fewest cells inside a pane's box: its three lines, and room for its id. */
const PANE_SIZE = { rows: PANE_LINE.activity + 1, cols: SHORT_ID + 2 * PADDING } as const;
/** The cells the diagram's outer border adds around the layout, on each axis. */
const BORDER_CELLS = 2;

/** One cell of the canvas: the sides its lines leave by, and the text written over it, if any. */
interface Cell {
  readonly sides: Set<Side>;
  text: { readonly char: string; readonly tone: Tone | undefined } | undefined;
}

type Canvas = Cell[][];
type PaneRect = WorkspaceGeometry["panes"][number];

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A border line from one cell to another on its row or its column, each cell on it told which sides it leaves by. */
function edge(canvas: Canvas, from: Point, to: Point): void {
  let step: Point = { x: 0, y: 1 };
  let sides: readonly [Side, Side] = ["up", "down"];
  if (from.y === to.y) {
    step = { x: 1, y: 0 };
    sides = ["left", "right"];
  }
  const length = Math.max(to.x - from.x, to.y - from.y);
  for (let index = 0; index <= length; index += 1) {
    const cell = canvas[from.y + step.y * index]?.[from.x + step.x * index];
    if (index > 0) {
      cell?.sides.add(sides[0]);
    }
    if (index < length) {
      cell?.sides.add(sides[1]);
    }
  }
}

/** The box around a pane's rectangle of the layout: its borders the cells just outside it on the canvas. */
function box(canvas: Canvas, rect: PaneRect): void {
  const corner = { left: rect.x, top: rect.y, right: rect.x + rect.cols + 1, bottom: rect.y + rect.rows + 1 };
  edge(canvas, { x: corner.left, y: corner.top }, { x: corner.right, y: corner.top });
  edge(canvas, { x: corner.left, y: corner.bottom }, { x: corner.right, y: corner.bottom });
  edge(canvas, { x: corner.left, y: corner.top }, { x: corner.left, y: corner.bottom });
  edge(canvas, { x: corner.right, y: corner.top }, { x: corner.right, y: corner.bottom });
}

/**
 * Writes the text from the cell on, cut in cells where the room ends. A wide character takes its two cells: the
 * second holds nothing of its own, so the row stays as wide as the canvas.
 */
function write(canvas: Canvas, at: Point & { readonly room: number }, piece: Piece): void {
  const { text, tone } = partsOf(piece);
  let { x } = at;
  for (const cluster of clustersOf(headOfCells(text, Math.max(0, at.room)))) {
    const cells = Bun.stringWidth(cluster);
    const row = canvas[at.y] ?? [];
    for (let taken = 0; taken < cells; taken += 1) {
      const cell = row[x + taken];
      if (cell !== undefined) {
        cell.text = { char: "", tone };
      }
    }
    const first = row[x];
    if (first !== undefined && cells > 0) {
      first.text = { char: cluster, tone };
    }
    x += cells;
  }
}

/** A pane's three lines inside its box, each cut to the box. */
function paneText(input: {
  readonly canvas: Canvas;
  readonly pane: PaneRect;
  readonly activities: ReadonlyMap<string, string>;
}): void {
  const { canvas, pane } = input;
  const at = { x: pane.x + 1 + PADDING, room: pane.cols - 2 * PADDING };
  const activity = input.activities.get(pane.seat);
  let state: Piece = toned("dim", "no seat");
  if (activity !== undefined) {
    state = stateWord(activity);
  }
  write(canvas, { ...at, y: pane.y + 1 + PANE_LINE.id }, toned("dim", pane.paneId.slice(0, SHORT_ID)));
  write(canvas, { ...at, y: pane.y + 1 + PANE_LINE.seat }, toned("name", pane.seat));
  write(canvas, { ...at, y: pane.y + 1 + PANE_LINE.activity }, state);
}

/**
 * The split's id on its divider: along a divider between stacked panes, and on the top border beside where a
 * divider between side-by-side panes starts, over the pane to its right, which is never narrower than the label.
 */
function splitLabel(canvas: Canvas, divider: WorkspaceGeometry["dividers"][number]): void {
  const label = toned("accent", ` ${divider.splitId.slice(0, SHORT_ID)} `);
  if (divider.axis === "vertical") {
    write(canvas, { x: divider.x + 1 + PADDING, y: divider.y + 1, room: divider.cols - 2 * PADDING }, label);
    return;
  }
  write(canvas, { x: divider.x + 2, y: divider.y, room: PANE_SIZE.cols }, label);
}

/** The glyph where the lines leaving by these sides meet. */
function junctionOf(sides: ReadonlySet<Side>, look: Look): string {
  return glyphsOf(look).junctions[SIDES.filter((side) => sides.has(side)).join(" ")] ?? " ";
}

/** One canvas row as a line: borders dim, text in its tones, each run of one tone one piece. */
function lineOf(row: readonly Cell[], look: Look): Line {
  const line: Piece[] = [];
  let run = "";
  let runTone: Tone | undefined;
  const flush = (): void => {
    if (runTone === undefined) {
      line.push(run);
    } else {
      line.push({ text: run, tone: runTone });
    }
    run = "";
  };
  for (const cell of row) {
    let { char, tone } = cell.text ?? { char: " ", tone: undefined };
    if (cell.text === undefined && cell.sides.size > 0) {
      char = junctionOf(cell.sides, look);
      tone = "dim";
    }
    if (tone !== runTone) {
      flush();
      runTone = tone;
    }
    run += char;
  }
  flush();
  return line;
}

/**
 * Where the panes go when the width cannot hold the layout side by side, as the attached viewer then shows one
 * pane at a time at full size: each pane at the full width, one under another, in the layout's order.
 */
function compactGeometry(geometry: WorkspaceGeometry, cols: number): WorkspaceGeometry {
  const panes = geometry.panes.map((pane, index) => ({
    ...pane,
    x: 0,
    y: index * (PANE_SIZE.rows + 1),
    cols,
    rows: PANE_SIZE.rows,
  }));
  return { isCompact: true, panes, dividers: [] };
}

/** Where the window's panes and dividers go inside a diagram `cols` wide, or one under another where it is too narrow. */
function layoutOf(window: WorkspaceWindow, cols: number): WorkspaceGeometry {
  const need = workspaceMinimum(window.root, PANE_SIZE);
  const options = { minCols: PANE_SIZE.cols, minRows: PANE_SIZE.rows };
  const geometry = workspaceGeometry(window.root, { cols, rows: need.rows, ...options });
  if (!geometry.isCompact) {
    return geometry;
  }
  return compactGeometry(workspaceGeometry(window.root, { ...need, ...options }), cols);
}

/**
 * The window's layout as boxes `width` cells wide, each pane's box with its id, its seat and the seat's
 * activity. A width too narrow for the layout draws each pane at the full width, one under another, after a
 * line that says so.
 */
export function windowDiagram(input: {
  readonly window: WorkspaceWindow;
  readonly activities: ReadonlyMap<string, string>;
  readonly width: number;
  readonly look: Look;
}): Block {
  const { window, activities, look } = input;
  const cols = Math.max(1, input.width - BORDER_CELLS);
  const geometry = layoutOf(window, cols);
  const height = Math.max(0, ...geometry.panes.map((pane) => pane.y + pane.rows)) + BORDER_CELLS;
  const canvas: Canvas = Array.from({ length: height }, () =>
    Array.from({ length: cols + BORDER_CELLS }, (): Cell => ({ sides: new Set(), text: undefined })),
  );
  for (const pane of geometry.panes) {
    box(canvas, pane);
    paneText({ canvas, pane, activities });
  }
  for (const divider of geometry.dividers) {
    splitLabel(canvas, divider);
  }
  const drawn = canvas.map((row) => lineOf(row, look));
  if (!geometry.isCompact) {
    return drawn;
  }
  return [[toned("dim", headOfCells("too narrow for its splits: each pane in turn", input.width))], ...drawn];
}
