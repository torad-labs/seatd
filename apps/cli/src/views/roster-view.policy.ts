import { activityOfRow, type SeatRow } from "@seatd/protocol/verb-results-roster";
import {
  countsOf,
  type PlacedSeat,
  type RosterLevel,
  type SeatGroup,
  seatGroupsOf,
  sortedSeats,
} from "../roster/roster-groups.policy.ts";
import { tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { inStateTone, stateWord } from "../style/state-tone.policy.ts";
import { type TreeNode, treeLines } from "../style/tree.policy.ts";
import { activityStrip, type StripRecord, type StripWindow } from "./activity-strip.policy.ts";
import { countText } from "./count-text.policy.ts";
import { scopeText } from "./scope-text.policy.ts";

/**
 * What a person reads of the seat list: a tree of the seats under their groups, each heading counting its
 * seats and how many of them are working, under a first line that totals the whole list; or, grouped by
 * nothing, one table. Where the daemon keeps activity history, each seat line carries a strip of its recent
 * activity, a cell per minute. Text a seat or its folder wrote goes in as it is: the output `seatd` prints through
 * escapes whatever a terminal would act on (`terminal-safe.policy.ts`).
 */

const FLAT_HEAD: readonly string[] = ["SEAT", "REPO", "WORK", "ACTIVITY", "STATE", "PID", "EPISODE"];
/** The flat table's column for the Claude Desktop session each pipe seat runs for, where any seat has one. */
const DESKTOP_HEAD = "DESKTOP";
/** The flat table's last column, where the seats carry a strip. */
const RECENT_HEAD = "RECENT";
const NO_VALUE = "-";
/** What ends the first word of a seat's state. */
const WORD_END = /[ ,]/u;

/** Each seat's record of activity over the minutes its strip covers, ending now. */
interface RecentActivity extends StripWindow {
  readonly records: ReadonlyMap<string, StripRecord>;
}

/** How a seat line is drawn: the look, and the seats' recent activity where the daemon keeps it. */
interface SeatLook {
  readonly look: Look;
  readonly recent?: RecentActivity | undefined;
}

/** How the seat's process stands: running, and whether in another scope than the seat's, exited or ended by a signal. */
function stateOf(row: SeatRow): string {
  if (!row.hasExited) {
    // A pipe seat's input and output are its caller's: it runs, and has no screen to show (docs/architecture.md).
    if (row.isPipe) {
      return `running pipe${scopeText(row)}`;
    }
    return `running${scopeText(row)}`;
  }
  if (row.exitCode !== undefined) {
    return `exited ${row.exitCode}`;
  }
  if (row.signal === undefined) {
    return "exited";
  }
  return `signal ${row.signal}`;
}

/** The seat's pid, where it has one: protocol 1 sends 0 for a seat whose process is not there yet. */
function pidOf(row: SeatRow): string {
  if (row.pid > 0) {
    return String(row.pid);
  }
  return NO_VALUE;
}

/** The state in the tone of its first word: running, exited or signal. */
function stateCell(row: SeatRow): Piece {
  const text = stateOf(row);
  const [word = text] = text.split(WORD_END);
  return inStateTone(word, text);
}

function activityOf(row: SeatRow, look: Look): Piece {
  const activity = activityOfRow(row);
  return inStateTone(activity, `${glyphsOf(look).activity[activity]} ${activity}`);
}

/** The seat's strip of recent activity, or none where the daemon keeps no history. */
function stripCells(seat: PlacedSeat, drawn: SeatLook): readonly Line[] {
  const { recent, look } = drawn;
  if (recent === undefined) {
    return [];
  }
  return [activityStrip(recent.records.get(seat.row.seat), { ...recent, look })];
}

/**
 * The first line: how many seats there are, and how many are working, idle, waiting and exited, and, when the daemon
 * assessed any as unknown, how many of those, so they are not counted as working.
 */
function totalsLine(seats: readonly PlacedSeat[]): Line {
  const counts = countsOf(seats);
  let unknown = "";
  if (counts.unknown > 0) {
    unknown = `, ${counts.unknown} unknown`;
  }
  return [
    `${countText(counts.seats, "seat")}: ${counts.working} working, ${counts.idle} idle, ${counts.waiting} waiting${unknown}, ${counts.exited} exited`,
  ];
}

/** A group's heading: its name, how many seats it holds, and how many of them are working. */
function headingOf(group: SeatGroup, look: Look): Line {
  const counts = countsOf(group.seats);
  return [
    toned("heading", group.label),
    toned("dim", `  ${countText(counts.seats, "seat")} ${glyphsOf(look).dot} ${counts.working} working`),
  ];
}

/**
 * A seat's cells: its glyph and name, its strip where there is one, activity, state, pid, and its episode and its
 * folder where it has them.
 */
function seatCells(seat: PlacedSeat, drawn: SeatLook): readonly (Piece | Line)[] {
  const { row } = seat;
  const activity = activityOfRow(row);
  const named: Line = [inStateTone(activity, glyphsOf(drawn.look).activity[activity]), " ", row.seat];
  const cells: (Piece | Line)[] = [named, ...stripCells(seat, drawn), stateWord(activity), stateCell(row)];
  cells.push(toned("dim", `pid ${pidOf(row)}`));
  if (row.hostSession !== undefined) {
    // The Claude Desktop session it runs for, last, by the id that reaches it as its name does (docs/architecture.md).
    cells.push(row.episodeLabel ?? "", seat.folder ?? "", toned("dim", `desktop ${row.hostSession}`));
  } else if (seat.folder !== undefined) {
    cells.push(row.episodeLabel ?? "", seat.folder);
  } else if (row.episodeLabel !== undefined) {
    cells.push(row.episodeLabel);
  }
  return cells;
}

function groupNode(group: SeatGroup, lineOf: (seat: PlacedSeat) => Line, look: Look): TreeNode {
  let children = group.groups.map((inner) => groupNode(inner, lineOf, look));
  if (group.groups.length === 0) {
    children = group.seats.map((seat): TreeNode => ({ line: lineOf(seat), children: [] }));
  }
  return { line: headingOf(group, look), children };
}

/** The seats under their groups, a level for each of `levels`, every seat line in the same columns. */
function treeOf(
  seats: readonly PlacedSeat[],
  input: SeatLook & { readonly levels: readonly RosterLevel[] },
): Block {
  const { look } = input;
  const lines = new Map<PlacedSeat, Line>();
  const aligned = tableLines({ rows: seats.map((seat) => seatCells(seat, input)) });
  for (const [index, seat] of seats.entries()) {
    lines.set(seat, aligned[index] ?? []);
  }
  const lineOf = (seat: PlacedSeat): Line => lines.get(seat) ?? [];
  const groups = seatGroupsOf(seats, input.levels).map((group) => groupNode(group, lineOf, look));
  return treeLines({ line: totalsLine(seats), children: groups }, { look, indent: "" });
}

/**
 * Every seat on one row of a table, in the columns a script can cut: the Claude Desktop session each runs for where
 * any seat has one, as the strip shows where the daemon keeps history, and the strip last.
 */
function flatOf(seats: readonly PlacedSeat[], drawn: SeatLook): Block {
  const isLinked = seats.some((seat) => seat.row.hostSession !== undefined);
  const desktopCells = (seat: PlacedSeat): readonly string[] => {
    if (!isLinked) {
      return [];
    }
    return [seat.row.hostSession ?? NO_VALUE];
  };
  const rows = sortedSeats(seats).map((seat): readonly (Piece | Line)[] => [
    seat.row.seat,
    seat.repo,
    seat.work,
    activityOf(seat.row, drawn.look),
    stateCell(seat.row),
    toned("dim", pidOf(seat.row)),
    seat.row.episodeLabel ?? NO_VALUE,
    ...desktopCells(seat),
    ...stripCells(seat, drawn),
  ]);
  const head = [...FLAT_HEAD];
  if (isLinked) {
    head.push(DESKTOP_HEAD);
  }
  if (drawn.recent !== undefined) {
    head.push(RECENT_HEAD);
  }
  return tableLines({ head, rows });
}

/**
 * The seat list as `--by` asks: a tree grouped by `levels`, or one table where it names none, each seat with its
 * strip of `recent` activity where that is given.
 */
function rosterBlock(
  input: SeatLook & { readonly seats: readonly PlacedSeat[]; readonly levels: readonly RosterLevel[] },
): Block {
  const { seats, levels } = input;
  if (seats.length === 0) {
    return [["no seats"]];
  }
  if (levels.length === 0) {
    return flatOf(seats, input);
  }
  return treeOf(seats, input);
}

export type { RecentActivity };
export { pidOf, rosterBlock, stateCell, totalsLine };
