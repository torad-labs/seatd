import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { invalidSeatNameFailure, renderScreenHash } from "@seatd/protocol/wire-refusals";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { DraftSubmitFailure, DraftSubmitReceipt } from "./draft-submit.service.ts";

type DraftSubmitContext = VerbContext<DraftSubmitVerbPorts>;

/** A login shell executes whatever is on its command line at Enter, so there is no draft to submit. */
function shellSeatFailure(): WireFailure {
  return {
    code: "BACKEND_DENIED",
    reason:
      "submit-draft refused: this seat's provider is a login shell, not an agent harness — Enter EXECUTES whatever is on its command line; nothing was typed",
  };
}

/** A pipe seat has no screen and no input box: its input belongs to the program that started it. */
function pipeSeatFailure(seat: SeatName): WireFailure {
  return {
    code: "BACKEND_DENIED",
    reason: `submit-draft refused: seat ${seat} is a pipe seat, whose input and output belong to the program that started it; it has no input box; nothing was typed`,
  };
}

function draftFailureOf(failure: DraftSubmitFailure, seat: string): WireFailure {
  if (failure.kind === "seatGone") {
    return { code: "UNKNOWN_SEAT", reason: `no screen for seat: ${seat}` };
  }
  return {
    code: "BACKEND_DENIED",
    reason:
      "submit-draft refused: seatd cannot read this program's input box (its harness profile names no inputBox), so it cannot tell a draft from a dialog; nothing was typed",
  };
}

async function runSubmitDraft(context: DraftSubmitContext, args: SeatArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  if (features.seats.isPipeSeat(seat.value)) {
    return { kind: "refused", failure: pipeSeatFailure(seat.value) };
  }
  if (features.seats.isShellSeat(seat.value)) {
    return { kind: "refused", failure: shellSeatFailure() };
  }
  const receipt = await features.draftSubmit.submitDraft(seat.value);
  if (!receipt.ok) {
    return { kind: "refused", failure: draftFailureOf(receipt.error, args.seat) };
  }
  const result: JsonObject = {
    outcome: receipt.value.outcome,
    enterPresses: receipt.value.enterPresses,
    screenHash: renderScreenHash(receipt.value.screenHash),
  };
  return { kind: "reply", result };
}

/**
 * The draft submit's block: Enter pressed at most once on text already in a seat's input box. It needs whether a
 * seat is a shell or a pipe seat, which it refuses before it reads anything, and the draft submit itself.
 */
interface DraftSubmitVerbPorts {
  readonly seats: { isShellSeat(seat: SeatName): boolean; isPipeSeat(seat: SeatName): boolean };
  readonly draftSubmit: {
    submitDraft(seat: SeatName): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>>;
  };
}

/** The draft submit's verbs, keyed by the protocol table's names. */
interface DraftSubmitVerbs {
  readonly submitDraft: VerbHandler<SeatArguments, VerbReply>;
}

function draftSubmitVerbs(features: DraftSubmitVerbPorts): DraftSubmitVerbs {
  return { submitDraft: handlerOf(features, { run: runSubmitDraft }) };
}

export type { DraftSubmitVerbPorts, DraftSubmitVerbs };
export { draftSubmitVerbs };
