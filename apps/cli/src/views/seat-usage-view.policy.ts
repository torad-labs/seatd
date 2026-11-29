import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isSeatUsageGap, type SeatScopeUsage, type SeatUsageResult } from "@seatd/protocol/verb-seat-usage";
import { type TableCell, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { meterPieces } from "../style/meter.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { cpuTimeText, sizeText } from "./size-text.policy.ts";

const HEAD = ["SEAT", "MEMORY", "", "CPU", "TASKS"] as const;
/** The CPU column where the host sums CPU time over the processes alive now, so a seat's can fall. */
const LIVE_CPU_HEAD = "CPU (LIVE)";

/** The memory a seat uses against its memoryHigh, and its memoryMax beside it: `96M of 4G high · max 6G`. */
function memoryFigure(usage: SeatScopeUsage, look: Look): Line {
  const { dot } = glyphsOf(look);
  const used = toned("accent", sizeText(usage.memoryBytes));
  let max: Line = [];
  if (usage.memoryMax !== null) {
    max = [" ", toned("dim", dot), ` max ${sizeText(usage.memoryMax)}`];
  }
  if (usage.memoryHigh === null) {
    return [used, ...max];
  }
  return [used, ` of ${sizeText(usage.memoryHigh)} high`, ...max];
}

/** CPU time since the scope started, and its user and system parts: `4.5s user 4.1s · system 0.4s`. */
function cpuFigure(usage: SeatScopeUsage, look: Look): Line {
  const { dot } = glyphsOf(look);
  return [
    cpuTimeText(usage.cpuUsec),
    toned("dim", ` user ${cpuTimeText(usage.cpuUserUsec)} ${dot} system ${cpuTimeText(usage.cpuSystemUsec)}`),
  ];
}

/** A seat's row: its name, its memory as a bar against its memoryHigh, its CPU time and its tasks. */
function usageRow(usage: SeatScopeUsage, look: Look): readonly TableCell[] {
  return [
    toned("name", usage.seat),
    meterPieces({ used: usage.memoryBytes, soft: usage.memoryHigh ?? undefined, look }),
    memoryFigure(usage, look),
    cpuFigure(usage, look),
    String(usage.tasks),
  ];
}

/**
 * `seatUsage`: one row per seat, its memory a bar against its memoryHigh with the figures beside it, then its CPU
 * time and tasks. A seat whose scope could not be read shows why in place of its figures.
 */
export function seatUsageBlock(result: SeatUsageResult, look: Look): Block {
  if (result.seats.length === 0) {
    return [[toned("dim", "no seats")]];
  }
  const rows = result.seats.map((usage): readonly TableCell[] => {
    if (isSeatUsageGap(usage)) {
      return [toned("name", usage.seat), toned("dim", usage.reason)];
    }
    return usageRow(usage, look);
  });
  const head: string[] = [...HEAD];
  if (result.accounting === "summed") {
    head[HEAD.indexOf("CPU")] = LIVE_CPU_HEAD;
  }
  return tableLines({ head, rows });
}

/** What `--json` prints: the reply's seats, and its accounting where the daemon said its host sums a seat's use. */
export function seatUsageWire(result: SeatUsageResult): JsonObject {
  const seats = result.seats.map((usage): JsonObject => ({ ...usage }));
  if (result.accounting === undefined) {
    return { seats };
  }
  return { seats, accounting: result.accounting };
}
