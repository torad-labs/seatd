import type { GroupStatusResult } from "@seatd/protocol/verb-group";
import { activityOfRow } from "@seatd/protocol/verb-results-roster";
import type { PlacedSeat } from "../roster/roster-groups.policy.ts";
import type { TableCell } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { meterPieces } from "../style/meter.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Line, Piece } from "../style/rich-line.types.ts";
import { sparkline } from "../style/sparkline.policy.ts";
import { inStateTone, stateWord } from "../style/state-tone.policy.ts";
import { activityStrip, RECENT_MINUTES } from "../views/activity-strip.policy.ts";
import { groupMemoryRow } from "../views/group-status-view.policy.ts";
import { pidOf, stateCell } from "../views/roster-view.policy.ts";
import { sizeText } from "../views/size-text.policy.ts";
import type { TopFrame } from "./top-frame.types.ts";
import type { TopSamples } from "./top-samples.policy.ts";

/*
 * A seat's line in `seatd top`, and a resource group's figures beside its heading. A seat line is its glyph and name,
 * its last half hour of activity, its CPU use with a sparkline of it, its memory with a bar against its memoryHigh,
 * its activity, its state and its pid; a column the daemon gives nothing for is left out.
 */

const SPARK_CELLS = 8;
const BAR_CELLS = 10;
/** One CPU, and the figure under which a percent keeps its tenths. */
const PERCENT = 100;
const TENTHS_BELOW = 10;

/** What every seat line is drawn from: the reading, the samples, the seat selected, and when and how it is drawn. */
interface SeatDrawing {
  readonly frame: TopFrame;
  readonly samples: TopSamples;
  readonly selected: string | undefined;
  readonly now: number;
  readonly look: Look;
}

/** A share of one CPU: `4.5%`, `52%`. */
function percentText(percent: number): string {
  if (percent < TENTHS_BELOW) {
    return `${Math.round(percent * TENTHS_BELOW) / TENTHS_BELOW}%`;
  }
  return `${Math.round(percent)}%`;
}

function cpuCell(seat: string, drawing: SeatDrawing): Line {
  const percents = drawing.samples.cpu.get(seat) ?? [];
  const last = percents.at(-1);
  if (last === undefined) {
    return [];
  }
  const spark = sparkline(percents, {
    cells: SPARK_CELLS,
    top: Math.max(PERCENT, ...percents),
    look: drawing.look,
  });
  return [percentText(last), " ", toned("accent", spark)];
}

function memoryCell(seat: string, drawing: SeatDrawing): Line {
  const usage = drawing.frame.usage?.get(seat);
  if (usage === undefined) {
    return [];
  }
  const bar = meterPieces({
    used: usage.memoryBytes,
    soft: usage.memoryHigh ?? undefined,
    look: drawing.look,
    cells: BAR_CELLS,
  });
  return [toned("accent", sizeText(usage.memoryBytes)), " ", ...bar];
}

/** The seat's cells, in the columns every seat line shares. */
function seatCells(seat: PlacedSeat, drawing: SeatDrawing): readonly TableCell[] {
  const { row } = seat;
  const { frame, look } = drawing;
  const glyphs = glyphsOf(look);
  let pointer: Piece = " ";
  if (row.seat === drawing.selected) {
    pointer = toned("accent", glyphs.pointer);
  }
  const activity = activityOfRow(row);
  const cells: TableCell[] = [
    [pointer, " ", inStateTone(activity, glyphs.activity[activity]), " ", row.seat],
  ];
  if (frame.records !== undefined) {
    cells.push(
      activityStrip(frame.records.get(row.seat), { now: drawing.now, minutes: RECENT_MINUTES, look }),
    );
  }
  if (frame.usage !== undefined) {
    cells.push(cpuCell(row.seat, drawing), memoryCell(row.seat, drawing));
  }
  cells.push(stateWord(activity), stateCell(row), toned("dim", `pid ${pidOf(row)}`));
  return cells;
}

/** A resource group's memory against its caps beside its heading, drawn as `groupStatus` draws it. */
function groupFigures(status: GroupStatusResult, look: Look): Line {
  return ["  memory ", ...groupMemoryRow(status, { look, cells: BAR_CELLS })];
}

export type { SeatDrawing };
export { groupFigures, percentText, seatCells };
