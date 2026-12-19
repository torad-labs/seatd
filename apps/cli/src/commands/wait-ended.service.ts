import type { ClientFailure } from "@seatd/client/client-failure";
import { type SeatEnd, seatEndFields } from "@seatd/protocol/seat-end";
import type { CommandContext } from "../cli/command-context.types.ts";
import { reportSuccess, viewOf } from "../cli/report.service.ts";
import { markLine } from "../style/blocks.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";

/*
 * Helpers for `seatd wait` when the daemon reports an already-reaped seat as `UNKNOWN_SEAT` with recorded `ended`
 * metadata (for example a pipe seat, a killed seat, or a seat evicted from tombstones).
 */

function isUnknownSeat(failure: ClientFailure): boolean {
  return failure.kind === "refused" && failure.error === "UNKNOWN_SEAT";
}

function isInterruptionOnly(ended: SeatEnd): boolean {
  return (
    (ended.end === "faultTruncated" || ended.end === "daemonShutdown") &&
    ended.exitCode === undefined &&
    ended.signal === undefined
  );
}

function endedOf(failure: ClientFailure): SeatEnd | undefined {
  if (failure.kind === "refused" && failure.error === "UNKNOWN_SEAT") {
    const { ended } = failure;
    if (ended === undefined || isInterruptionOnly(ended)) {
      return undefined;
    }
    return ended;
  }
  return undefined;
}

function endedDetailOf(ended: SeatEnd): string | undefined {
  if (ended.end === "killed") {
    return "killed";
  }
  if (ended.signal !== undefined) {
    return `signal ${ended.signal}`;
  }
  if (ended.exitCode !== undefined) {
    return `exit ${ended.exitCode}`;
  }
  return ended.end;
}

function waitEndedBlock(seat: string, options: { readonly ended: SeatEnd; readonly look: Look }): Block {
  const lines: Line[] = [
    markLine({
      look: options.look,
      isDone: true,
      text: [toned("name", seat), " reached ", toned("accent", "dead")],
    }),
  ];
  const detail = endedDetailOf(options.ended);
  if (detail !== undefined) {
    lines.push(["  ", toned("dim", detail)]);
  }
  return lines;
}

function reportEnded(
  context: CommandContext,
  result: { readonly seat: string; readonly ended: SeatEnd },
): number {
  return reportSuccess(
    context.report,
    viewOf({
      wire: {
        seat: result.seat,
        matched: "dead",
        status: null,
        ...seatEndFields(result.ended),
      },
      out: waitEndedBlock(result.seat, {
        ended: result.ended,
        look: context.report.looks.out,
      }),
    }),
  );
}

export { endedOf, isUnknownSeat, reportEnded };
