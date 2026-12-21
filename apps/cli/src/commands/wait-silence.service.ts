import type { ClientEvent } from "@seatd/client/seatd-client";
import type { SeatSilenceMessage } from "@seatd/protocol/messages.types";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { CommandContext } from "../cli/command-context.types.ts";
import { reportSuccess, viewOf } from "../cli/report.service.ts";
import { statusWire } from "../cli/wire-json.policy.ts";
import { markLine } from "../style/blocks.policy.ts";
import { toned } from "../style/paint.policy.ts";

/*
 * `seatd wait --until ...,silent --silent-for <duration>`: the subscription asks the daemon to say when the seat has
 * printed nothing that long. The wait notes the latest `silent` the stream carried, forgets it on `resumed` or new
 * output, and once the status read that follows does not settle the wait otherwise, matches `silent` with it.
 */

const MS_PER_SECOND = 1000;

/** The silence the daemon last reported and no output has ended since. */
export interface SilenceSeen {
  latest: SeatSilenceMessage | undefined;
}

/** The seat's events, passed on as they come, noting the silence they report. */
export async function* noteSilence(
  events: AsyncIterable<ClientEvent>,
  seen: SilenceSeen,
): AsyncGenerator<ClientEvent, void, void> {
  for await (const event of events) {
    if (event.kind === "silent") {
      seen.latest = event;
    } else if (event.kind === "resumed" || event.kind === "output") {
      seen.latest = undefined;
    }
    yield event;
  }
}

export function reportSilent(
  context: CommandContext,
  result: { readonly silence: SeatSilenceMessage; readonly status: StatusResult },
): number {
  const { silence, status } = result;
  const quietSeconds = Math.round(silence.silentForMs / MS_PER_SECOND);
  return reportSuccess(
    context.report,
    viewOf({
      wire: {
        seat: status.seat,
        matched: "silent",
        silence: {
          silentForMs: silence.silentForMs,
          lastOutputAt: silence.lastOutputAt,
          processCount: silence.processCount ?? null,
          cpuDeltaTicks: silence.cpuDeltaTicks ?? null,
        },
        status: statusWire(status),
      },
      out: [
        markLine({
          look: context.report.looks.out,
          isDone: true,
          text: [
            toned("name", status.seat),
            " reached ",
            toned("accent", "silent"),
            ` (no output for ${quietSeconds}s)`,
          ],
        }),
      ],
    }),
  );
}
