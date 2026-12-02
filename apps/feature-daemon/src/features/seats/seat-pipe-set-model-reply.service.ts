import { pipeControlResultOf } from "@seatd/protocol/verb-pipe-control-results";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatName } from "#kernel/seat-name.ts";
import type { PipeControlOutcomeErrorKind } from "./seat-pipe-input.types.ts";

/*
 * What a `setModel` answers once its attempts are done: a switch, a refusal that changed nothing, or a failure that
 * may still take effect, said in a field (`uncertain`, `mayStillLand`) a caller reads, with the words for people
 * beside it.
 */

/** One switch across its attempts: the time it must be answered by, and the Desktop calls that went unanswered. */
interface SetModelAttempt {
  readonly seat: SeatName;
  readonly model: string;
  readonly deadline: number;
  readonly shouldReportUncertain: true | undefined;
  /** Siblings that put the call to Desktop and heard nothing back: Desktop may still make that switch. */
  readonly unanswered: SeatName[];
}

/** What the caller is owed besides the outcome: a Desktop call that may still land switches Desktop after all. */
function stillMayLand(attempt: SetModelAttempt): string | undefined {
  if (attempt.unanswered.length === 0) {
    return undefined;
  }
  return `Desktop was also asked through ${attempt.unanswered.join(", ")} and did not answer in time; if that call still lands, Desktop switches to ${attempt.model} and keeps it.`;
}

function joined(...parts: readonly (string | undefined)[]): string | undefined {
  const said = parts.filter((part): part is string => part !== undefined && part.length > 0);
  if (said.length === 0) {
    return undefined;
  }
  return said.join(" ");
}

/**
 * A switch that did not happen. It is `uncertain`, a field a caller reads, when the attempt that failed may still
 * take effect or a Desktop call made on the way may still land; otherwise it is `settled` if given, else refused.
 */
function failedSwitch(
  attempt: SetModelAttempt,
  failure: {
    readonly reason: string;
    readonly errorKind?: PipeControlOutcomeErrorKind | undefined;
    readonly settled?: "unsupported";
  },
): VerbReply {
  const reason = joined(failure.reason, stillMayLand(attempt)) ?? failure.reason;
  let status: "unsupported" | "uncertain" | undefined = failure.settled;
  if (attempt.shouldReportUncertain && (failure.errorKind === "uncertain" || attempt.unanswered.length > 0)) {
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
  // Once Desktop switched, a call to it that lands late asks for what it already did.
  let { note } = outcome;
  if (outcome.via === "pipe") {
    note = joined(note, stillMayLand(attempt));
  }
  return {
    kind: "reply",
    result: pipeControlResultOf({
      seat: attempt.seat,
      kind: "setModel",
      model: attempt.model,
      via: outcome.via,
      isPersistedInDesktop: outcome.via === "desktop",
      ...(note !== undefined && { note }),
      ...(outcome.via === "pipe" && attempt.unanswered.length > 0 && { canStillLand: true }),
    }),
  };
}

export type { SetModelAttempt };
export { failedSwitch, switched };
