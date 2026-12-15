import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatName } from "#kernel/seat-name.ts";
import type { PipeControlOutcomeErrorKind } from "./seat-pipe-input.types.ts";

interface SetModelAttempt {
  readonly seat: SeatName;
  readonly model: string;
  readonly shouldReportUncertain: true | undefined;
}

function failedSwitch(
  attempt: SetModelAttempt,
  failure: {
    readonly reason: string;
    readonly errorKind?: PipeControlOutcomeErrorKind | undefined;
    readonly settled?: "unsupported";
  },
): VerbReply {
  const { reason } = failure;
  let status: "unsupported" | "uncertain" | undefined = failure.settled;
  if (attempt.shouldReportUncertain && failure.errorKind === "uncertain") {
    status = "uncertain";
  }
  if (status === undefined) {
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
  }
  return {
    kind: "reply",
    result: pipeControlResultOf({ seat: attempt.seat, kind: "setModel", status, reason }),
  };
}

function switched(
  attempt: SetModelAttempt,
  outcome: { readonly via: "desktop" | "pipe"; readonly note?: string | undefined },
): VerbReply {
  const { note } = outcome;
  return {
    kind: "reply",
    result: pipeControlResultOf({
      seat: attempt.seat,
      kind: "setModel",
      model: attempt.model,
      via: outcome.via,
      isPersistedInDesktop: outcome.via === "desktop",
      ...(note !== undefined && { note }),
    }),
  };
}

export type { SetModelAttempt };
export { failedSwitch, switched };
