import type {
  ActivityChange,
  ActivityHistoryResult,
  SeatActivityHistory,
} from "@seatd/protocol/verb-activity-history";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { inStateTone } from "../style/state-tone.policy.ts";
import { activityStrip, minuteScale } from "./activity-strip.policy.ts";
import { agoText, clockText, spanText } from "./age-text.policy.ts";
import { countText } from "./count-text.policy.ts";

/*
 * `activityHistory` as a person reads it: per seat, a heading with when its record began, the strip of its last
 * minutes under a scale of minutes ago, and its changes in order, each with its time and how long it held.
 */

const INDENT = "  ";

/** What the view is drawn for: the look, the time it is now, and the minutes each strip covers. */
interface HistoryViewOptions {
  readonly look: Look;
  readonly now: number;
  readonly minutes: number;
}

/** The seat's name, when its record began, and how many changes it shows. */
function headingOf(history: SeatActivityHistory, options: HistoryViewOptions): Line {
  const { dot } = glyphsOf(options.look);
  return [
    toned("heading", history.seat),
    toned("dim", `  record began ${agoText({ at: history.since, now: options.now })} ${dot} `),
    toned("dim", countText(history.changes.length, "change")),
  ];
}

/** One change: its time, its state's glyph and word in the state's tone, and how long it held or has held. */
function changeLine(
  change: ActivityChange,
  until: { readonly at: number; readonly isOngoing: boolean },
  look: Look,
): Line {
  const glyph = glyphsOf(look).activity[change.state];
  let held = `for ${spanText({ at: change.at, now: until.at })}`;
  if (until.isOngoing) {
    held = `since ${spanText({ at: change.at, now: until.at })} ago`;
  }
  return [
    INDENT,
    toned("dim", clockText(change.at)),
    "  ",
    inStateTone(change.state, `${glyph} ${change.state.padEnd("working".length)}`),
    "  ",
    toned("dim", held),
  ];
}

/** The seat's changes, the one in force before the window first, each held until the next or until now. */
function changeLines(history: SeatActivityHistory, options: HistoryViewOptions): Line[] {
  const lines: Line[] = [];
  if (history.held !== null) {
    const [next] = history.changes;
    lines.push([
      ...changeLine(
        history.held,
        { at: next?.at ?? options.now, isOngoing: next === undefined },
        options.look,
      ),
      toned("dim", " (before the window)"),
    ]);
  }
  history.changes.forEach((change, index) => {
    const next = history.changes[index + 1];
    lines.push(
      changeLine(change, { at: next?.at ?? options.now, isOngoing: next === undefined }, options.look),
    );
  });
  return lines;
}

function seatLines(history: SeatActivityHistory, options: HistoryViewOptions): Line[] {
  return [
    headingOf(history, options),
    [INDENT, toned("dim", minuteScale(options.minutes))],
    [INDENT, ...activityStrip(history, options)],
    ...changeLines(history, options),
  ];
}

/** Each seat's record, a blank line between two seats. */
export function activityHistoryBlock(result: ActivityHistoryResult, options: HistoryViewOptions): Block {
  if (result.seats.length === 0) {
    return [[toned("dim", "no seats")]];
  }
  return result.seats.flatMap((history, index): Line[] => {
    const lines = seatLines(history, options);
    if (index === 0) {
      return lines;
    }
    return [[], ...lines];
  });
}
