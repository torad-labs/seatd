import type { ActivityChange, HistoryState } from "@seatd/protocol/verb-activity-history";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Line, Piece } from "../style/rich-line.types.ts";
import { inStateTone } from "../style/state-tone.policy.ts";

/*
 * A seat's activity over the last minutes as a strip, one cell per minute, oldest on the left: each cell is the
 * glyph of the state that held most of that minute, in its tone, so a pipe reads it by its glyphs alone. A minute
 * the daemon's record does not reach is a dim dot. `activityHistory`, `list` and `top` draw it alike.
 */

const MS_PER_MINUTE = 60_000;
/** The steps the scale over a strip marks minutes at, in minutes: the first that leaves at most `MOST_MARKS`. */
const SCALE_STEPS = {
  five: 5,
  ten: 10,
  quarter: 15,
  half: 30,
  hour: 60,
  twoHours: 120,
  fourHours: 240,
} as const;
const MOST_MARKS = 6;
const NOW_MARK = "now";
/**
 * The minutes of activity each seat's line carries in `list` and `top`, the last half hour: read from the daemon
 * over these minutes and drawn over them, so the strip reads right.
 */
const RECENT_MINUTES = 30;

/** The part of a seat's record a strip is drawn from: the change in force before it, and its changes in order. */
interface StripRecord {
  readonly held: ActivityChange | null;
  readonly changes: readonly ActivityChange[];
}

/** A seat the history has no record of: nothing held, nothing changed, so its strip is all empty minutes. */
const NO_RECORD: StripRecord = { held: null, changes: [] };

/** The minutes a strip covers, ending now. */
interface StripWindow {
  readonly now: number;
  readonly minutes: number;
}

/** How long each state held between `from` and `to`, from the record's changes. */
function timeInEach(
  changes: readonly ActivityChange[],
  span: { readonly from: number; readonly to: number },
): Map<HistoryState, number> {
  const spent = new Map<HistoryState, number>();
  changes.forEach((change, index) => {
    const begin = Math.max(change.at, span.from);
    const end = Math.min(changes[index + 1]?.at ?? span.to, span.to);
    if (end > begin) {
      spent.set(change.state, (spent.get(change.state) ?? 0) + end - begin);
    }
  });
  return spent;
}

/** The record's changes with the one in force before them first, when there is one. */
function timelineOf(record: StripRecord): readonly ActivityChange[] {
  if (record.held === null) {
    return record.changes;
  }
  return [record.held, ...record.changes];
}

/** The state that held most of each minute of the window, oldest first; undefined where the record has none. */
function minuteStates(record: StripRecord, window: StripWindow): readonly (HistoryState | undefined)[] {
  const changes = timelineOf(record);
  const start = window.now - window.minutes * MS_PER_MINUTE;
  return Array.from({ length: window.minutes }, (_cell, index): HistoryState | undefined => {
    const from = start + index * MS_PER_MINUTE;
    const spent = timeInEach(changes, { from, to: Math.min(from + MS_PER_MINUTE, window.now) });
    let most: HistoryState | undefined;
    for (const [state, ms] of spent) {
      if (most === undefined || ms > (spent.get(most) ?? 0)) {
        most = state;
      }
    }
    return most;
  });
}

/**
 * The strip: a run of cells in one state is one piece, so a terminal gets one color change per run. A seat with no
 * record, undefined, is all empty minutes.
 */
function activityStrip(record: StripRecord | undefined, window: StripWindow & { readonly look: Look }): Line {
  const glyphs = glyphsOf(window.look);
  const pieces: Piece[] = [];
  let run: { state: HistoryState | undefined; length: number } | undefined;
  const flush = (): void => {
    if (run === undefined) {
      return;
    }
    if (run.state === undefined) {
      pieces.push(toned("dim", glyphs.dot.repeat(run.length)));
    } else {
      pieces.push(inStateTone(run.state, glyphs.activity[run.state].repeat(run.length)));
    }
  };
  for (const state of minuteStates(record ?? NO_RECORD, window)) {
    if (run !== undefined && run.state === state) {
      run.length += 1;
    } else {
      flush();
      run = { state, length: 1 };
    }
  }
  flush();
  return pieces;
}

/** The marks over a strip of `minutes` cells: how many minutes ago each step's cell begins, then "now" at its end. */
function minuteScale(minutes: number): string {
  const steps: readonly number[] = Object.values(SCALE_STEPS);
  const step = steps.find((candidate) => minutes / candidate <= MOST_MARKS) ?? steps.at(-1) ?? minutes;
  let scale = "";
  for (let index = 0; index < minutes; index += 1) {
    const ago = minutes - index;
    if (ago % step === 0 && (scale.length === 0 || scale.length < index)) {
      scale = `${scale.padEnd(index)}${ago}m`;
    }
  }
  if (scale.length < minutes - NOW_MARK.length) {
    scale = `${scale.padEnd(minutes - NOW_MARK.length)}${NOW_MARK}`;
  }
  return scale;
}

export type { StripRecord, StripWindow };
export { activityStrip, minuteScale, minuteStates, RECENT_MINUTES };
