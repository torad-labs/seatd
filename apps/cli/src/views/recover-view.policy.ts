import type { RecoverResult } from "@seatd/protocol/verb-results-lifecycle";
import { markLine, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Piece } from "../style/rich-line.types.ts";
import { named } from "./action-view.policy.ts";
import { countText } from "./count-text.policy.ts";

const TABLE_INDENT = "  ";

/** The line over the table: what recover did in all, crossed when any seat failed. */
function verdictLine(result: RecoverResult, look: Look): Line {
  const total = result.recovered.length + result.failed.length;
  if (result.failed.length === 0) {
    return markLine({ look, isDone: true, text: [`recovered ${countText(total, "declared seat")}`] });
  }
  return markLine({
    look,
    isDone: false,
    text: [
      `recovered ${result.recovered.length} of ${countText(total, "declared seat")}, `,
      toned("bad", `${result.failed.length} failed`),
    ],
  });
}

/**
 * Every declared seat recover acted on, one row each: a mark, the seat, its outcome, and the pid and wake of a
 * seat it spawned or why one failed. The failed rows are kept in the one table, crossed and red, so none is missed.
 */
export function recoveredBlock(result: RecoverResult, look: Look): Block {
  if (result.recovered.length === 0 && result.failed.length === 0) {
    return [markLine({ look, isDone: true, text: ["nothing to recover"] })];
  }
  const glyphs = glyphsOf(look);
  const recovered = result.recovered.map((row): Piece[] => {
    let wake = "wake not sent";
    if (row.isWakeSent) {
      wake = "wake sent";
    }
    return [
      toned("good", glyphs.check),
      named(row.seat),
      toned("good", "recovered"),
      `pid ${row.pid} ${glyphs.dot} ${wake}`,
    ];
  });
  const failed = result.failed.map((row): Piece[] => [
    toned("bad", glyphs.cross),
    named(row.seat),
    toned("bad", "failed"),
    row.reason,
  ]);
  return [
    verdictLine(result, look),
    ...tableLines({
      head: ["", "seat", "outcome", "detail"],
      rows: [...recovered, ...failed],
      indent: TABLE_INDENT,
    }),
  ];
}
