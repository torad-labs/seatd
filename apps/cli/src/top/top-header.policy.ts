import type { RosterLevel } from "../roster/roster-groups.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { sparkline } from "../style/sparkline.policy.ts";
import { clockText } from "../views/age-text.policy.ts";
import { totalsLine } from "../views/roster-view.policy.ts";
import { sizeText } from "../views/size-text.policy.ts";
import type { TopFrame, TopView } from "./top-frame.types.ts";
import type { TopSamples } from "./top-samples.policy.ts";
import { percentText } from "./top-seat-line.policy.ts";

/*
 * The header of `seatd top`, four lines: what the view shows and when it was read, the seats totalled by what they
 * are doing, the CPU and memory of every seat together as sparklines over the time the view has been open, and a
 * line about the view itself.
 */

const MS_PER_SECOND = 1000;
/** The most cells each header sparkline takes, and the cells the rest of its line needs beside the two. */
const SPARK_MOST = 40;
const SPARK_ROOM = 40;
const SPARK_HALVES = 2;

function groupingText(levels: readonly RosterLevel[]): string {
  if (levels.length === 0) {
    return "no groups";
  }
  return `grouped by ${levels.join(", then ")}`;
}

function titleLine(view: TopView): Line {
  const { dot } = glyphsOf(view.look);
  const every = `every ${view.intervalMs / MS_PER_SECOND}s`;
  return [
    toned("heading", "seatd top"),
    toned("dim", `  ${groupingText(view.state.levels)} ${dot} ${every} ${dot} ${clockText(view.now)}`),
  ];
}

/** The seats totalled as the first line of `seatd list` totals them, and the filter the view shows them through. */
function topTotalsLine(frame: TopFrame | undefined, filter: string): Line {
  const line = totalsLine(frame?.seats ?? []);
  if (filter === "") {
    return line;
  }
  return [...line, toned("dim", `  showing those matching ${filter}`)];
}

/** The last figure as `text` writes it, or a dash before there is one. */
function lastText(figures: readonly number[], text: (figure: number) => string): string {
  const last = figures.at(-1);
  if (last === undefined) {
    return "-";
  }
  return text(last);
}

function usageLine(view: TopView, samples: TopSamples): Line {
  if (view.frame !== undefined && view.frame.usage === undefined) {
    return [toned("dim", "cpu and memory: not reported for these seats")];
  }
  const cells = Math.max(1, Math.min(SPARK_MOST, Math.floor((view.size.cols - SPARK_ROOM) / SPARK_HALVES)));
  const { look } = view;
  return [
    toned("label", "cpu "),
    toned("accent", sparkline(samples.totalCpu, { cells, look })),
    ` ${lastText(samples.totalCpu, percentText)}   `,
    toned("label", "memory "),
    toned("accent", sparkline(samples.totalMemory, { cells, look })),
    ` ${lastText(samples.totalMemory, sizeText)}`,
  ];
}

function headerLines(view: TopView): Block {
  return [
    titleLine(view),
    topTotalsLine(view.frame, view.state.filter),
    usageLine(view, view.samples),
    view.notice ?? [],
  ];
}

export { headerLines };
