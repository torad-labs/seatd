import {
  type PlacedSeat,
  type SeatGroup,
  seatGroupsOf,
  sortedSeats,
} from "../roster/roster-groups.policy.ts";
import { fieldLines, markLine, panel, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { type TreeNode, treeLines } from "../style/tree.policy.ts";
import { RECENT_MINUTES } from "../views/activity-strip.policy.ts";
import { countText } from "../views/count-text.policy.ts";
import { statusBlock } from "../views/status-view.policy.ts";
import type { TopFrame, TopView } from "./top-frame.types.ts";
import { headerLines } from "./top-header.policy.ts";
import { groupFigures, type SeatDrawing, seatCells } from "./top-seat-line.policy.ts";
import { isShown, selectedIn, type TopState } from "./top-state.policy.ts";

/*
 * The whole screen of `seatd top`, top to bottom: the header, then the seats grouped as the state asks with the
 * selection kept in sight, or the panel open over them, then the keys. A terminal too small for that is asked for
 * more room instead. Every piece is painted, and so escaped, when it is written.
 */

/** The smallest terminal the view is drawn in. */
const LEAST = { cols: 60, rows: 10 } as const;
const FOOTER_ROWS = 1;
/** The strip's column, named for the minutes the strip covers. */
const STRIP_HEAD = `LAST ${RECENT_MINUTES} MIN`;
const FLAT_HEAD: readonly string[] = ["  SEAT", STRIP_HEAD, "CPU", "MEMORY", "ACTIVITY", "STATE", "PID"];

/** The keys `?` lists. */
const KEYS: readonly (readonly [string, string])[] = [
  ["up down  j k", "move the selection"],
  ["enter", "attach to the selected seat, read-only; detach to come back"],
  ["s", "the selected seat's status; esc closes it"],
  ["/", "filter by seat name, repository or work; enter keeps it, esc clears it"],
  ["g", "group by repo,work, repo, work, group, or none"],
  ["?", "these keys; esc closes them"],
  ["q", "quit"],
];

/** The groups' seats in the order the tree draws them, and each line of the tree in that order. */
function seatsInOrder(groups: readonly SeatGroup[]): readonly PlacedSeat[] {
  return groups.flatMap((group) => {
    if (group.groups.length === 0) {
      return group.seats;
    }
    return seatsInOrder(group.groups);
  });
}

/** The seats the filter shows, in the order they are drawn. */
function shownSeats(frame: TopFrame | undefined, state: TopState): readonly PlacedSeat[] {
  const seats = (frame?.seats ?? []).filter((seat) => isShown(seat, state.filter));
  if (state.levels.length === 0) {
    return sortedSeats(seats);
  }
  return seatsInOrder(seatGroupsOf(seats, state.levels));
}

/** The lines of the seats, and the line the selection is on. */
interface SeatLines {
  readonly lines: Block;
  readonly selectedAt: number;
}

function treeOf(
  shown: readonly PlacedSeat[],
  input: { readonly view: TopView; readonly drawing: SeatDrawing },
): SeatLines {
  const { view, drawing } = input;
  const { look } = view;
  const aligned = tableLines({ rows: shown.map((seat) => seatCells(seat, drawing)) });
  const lineOf = new Map(shown.map((seat, index): [PlacedSeat, Line] => [seat, aligned[index] ?? []]));
  let at = 0;
  let selectedAt = 0;
  const nodeOf = (group: SeatGroup, depth: number): TreeNode => {
    at += 1;
    const heading: Piece[] = [
      toned("heading", group.label),
      toned("dim", `  ${countText(group.seats.length, "seat")}`),
    ];
    const status = view.frame?.groups.get(group.label);
    if (view.state.levels[depth] === "group" && status !== undefined) {
      heading.push(...groupFigures(status, look));
    }
    if (group.groups.length > 0) {
      return { line: heading, children: group.groups.map((inner) => nodeOf(inner, depth + 1)) };
    }
    const children = group.seats.map((seat): TreeNode => {
      if (seat.row.seat === drawing.selected) {
        selectedAt = at;
      }
      at += 1;
      return { line: lineOf.get(seat) ?? [], children: [] };
    });
    return { line: heading, children };
  };
  const groups = seatGroupsOf(shown, view.state.levels).map((group) => nodeOf(group, 0));
  return { lines: treeLines({ line: [], children: groups }, { look, indent: "" }).slice(1), selectedAt };
}

function flatOf(shown: readonly PlacedSeat[], drawing: SeatDrawing): SeatLines {
  const head = FLAT_HEAD.filter((column) => {
    if (column === STRIP_HEAD) {
      return drawing.frame.records !== undefined;
    }
    return drawing.frame.usage !== undefined || (column !== "CPU" && column !== "MEMORY");
  });
  const lines = tableLines({ head, rows: shown.map((seat) => seatCells(seat, drawing)) });
  const selectedAt =
    Math.max(
      0,
      shown.findIndex((seat) => seat.row.seat === drawing.selected),
    ) + 1;
  return { lines, selectedAt };
}

function noSeatsText(filter: string): string {
  if (filter === "") {
    return "no seats";
  }
  return `no seat matches ${filter}`;
}

/** The seat lines that fit in `room` rows, scrolled so the selection is among them. */
function seatRows(view: TopView, room: number): Block {
  const { frame, state } = view;
  if (frame === undefined) {
    return [[toned("dim", "reading the seats…")]];
  }
  const shown = shownSeats(frame, state);
  if (shown.length === 0) {
    return [[toned("dim", noSeatsText(state.filter))]];
  }
  const selected = selectedIn(
    state,
    shown.map((seat) => seat.row.seat),
  );
  const drawing: SeatDrawing = { frame, samples: view.samples, selected, now: view.now, look: view.look };
  let drawn = flatOf(shown, drawing);
  if (state.levels.length > 0) {
    drawn = treeOf(shown, { view, drawing });
  }
  const start = Math.max(0, drawn.selectedAt - room + 1);
  return drawn.lines.slice(start, start + room);
}

function keysPanel(look: Look): Block {
  const fields = KEYS.map(([label, text]) => ({ label, value: [text] }));
  return panel({ title: [toned("heading", "keys")], body: fieldLines(fields), look });
}

/** What the body shows: the panel that is open, or the seats. */
function bodyRows(view: TopView, room: number): Block {
  const { mode } = view.state;
  if (mode.kind === "keys") {
    return keysPanel(view.look).slice(0, room);
  }
  if (mode.kind === "status") {
    if (view.status?.seat !== mode.seat) {
      return [[toned("dim", `reading the status of ${mode.seat}…`)]];
    }
    const { read } = view.status;
    if (!read.ok) {
      const text = [`the status of ${mode.seat} cannot be read: ${read.error.reason}`];
      return [markLine({ look: view.look, isDone: false, text })];
    }
    return statusBlock(read.value, view.look).slice(0, room);
  }
  return seatRows(view, room);
}

function footerLine(view: TopView): Line {
  if (view.state.mode.kind === "filtering") {
    return [
      toned("label", "filter "),
      view.state.filter,
      toned("accent", "_"),
      toned("dim", "  enter keeps it, esc clears it"),
    ];
  }
  const { dot } = glyphsOf(view.look);
  const hints = ["q quit", "j k move", "enter attach", "s status", "/ filter", "g grouping", "? keys"];
  return [toned("dim", hints.join(`  ${dot} `))];
}

/** The screen as lines, no more than the terminal's rows. */
function topBlock(view: TopView): Block {
  const { cols, rows } = view.size;
  if (cols < LEAST.cols || rows < LEAST.rows) {
    return [
      [
        `make the terminal at least ${LEAST.cols} by ${LEAST.rows} cells to see the view; it is ${cols} by ${rows}`,
      ],
    ];
  }
  const header = headerLines(view);
  const room = rows - header.length - FOOTER_ROWS;
  const body = bodyRows(view, room);
  const gap = Array.from({ length: Math.max(0, room - body.length) }, (): Line => []);
  return [...header, ...body, ...gap, footerLine(view)];
}

export { shownSeats, topBlock };
