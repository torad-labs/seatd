import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type {
  SessionBindArguments,
  SessionClearArguments,
  SessionInspection,
} from "@seatd/protocol/verb-session-identity";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SessionIdentity } from "./session-identity.port.ts";

interface SessionVerbPorts {
  readonly sessions?: SessionIdentity | undefined;
  readonly knownSeats: { isKnown(seat: string): boolean };
}

function inspectionJson(inspection: SessionInspection): JsonObject {
  return { ...inspection, candidates: inspection.candidates.map((candidate) => ({ ...candidate })) };
}

function runSession(
  context: VerbContext<SessionVerbPorts>,
  args: SeatArguments & { readonly selection?: string; readonly sessionId?: string },
): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  if (!context.features.knownSeats.isKnown(seat.value)) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  const { sessions } = context.features;
  if (sessions === undefined) {
    return Promise.resolve({
      kind: "refused",
      failure: { code: "BACKEND_DENIED", reason: "session inspection is unavailable" },
    });
  }
  if (args.selection === undefined) {
    return Promise.resolve({ kind: "reply", result: inspectionJson(sessions.inspectSession(seat.value)) });
  }
  const bound = sessions.bindSession(seat.value, {
    selection: args.selection,
    sessionId: args.sessionId,
  });
  if (!bound.ok) {
    return Promise.resolve({ kind: "refused", failure: { code: "MALFORMED", reason: bound.reason } });
  }
  return Promise.resolve({ kind: "reply", result: inspectionJson(bound.result) });
}

export interface SessionIdentityVerbs {
  readonly sessionInspect: VerbHandler<SeatArguments, VerbReply>;
  readonly sessionBind: VerbHandler<SessionBindArguments, VerbReply>;
  readonly sessionClear: VerbHandler<SessionClearArguments, VerbReply>;
}

export function sessionIdentityVerbs(features: SessionVerbPorts): SessionIdentityVerbs {
  return {
    sessionInspect: handlerOf(features, { run: runSession }),
    sessionBind: handlerOf(features, { run: runSession }),
    sessionClear: handlerOf(features, { run: runSession }),
  };
}
