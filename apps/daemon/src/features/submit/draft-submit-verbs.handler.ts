import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SubmitDraftArguments } from "@seatd/protocol/verb-submit-draft";
import { invalidSeatNameFailure, renderScreenHash } from "@seatd/protocol/wire-refusals";
import type { Result } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { DraftSubmitFailure, DraftSubmitReceipt, DraftSubmitRequest } from "./draft-submit.service.ts";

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
  if (failure.kind === "seatClosing") {
    return {
      code: "BACKEND_DENIED",
      reason: `seat-closing: seat ${seat} recorded its Done for ${formatSeatId(failure.episode)} and its run is ending; start or resume it to send more; nothing was typed`,
    };
  }
  if (failure.kind === "inputRefused") {
    // `holderLost` leaves it unknown whether the Enter arrived, so the reply never says nothing was pressed.
    return {
      code: "BACKEND_DENIED",
      reason: `submit-draft refused: the terminal of seat ${seat} did not take the Enter (${failure.reason}); read the seat before pressing again`,
    };
  }
  return {
    code: "BACKEND_DENIED",
    reason:
      "submit-draft refused: seatd cannot read this program's input box (its harness profile names no inputBox), so it cannot tell a draft from a dialog; nothing was typed",
  };
}

/**
 * The reply: how it ended, its Enter presses and the last frame's hash, with the box's text, its id and whether the box
 * was scrolled past the draft's start (`scrolledPastStart`) when it has them.
 */
function resultOf(receipt: DraftSubmitReceipt): JsonObject {
  const result: JsonObject = {
    outcome: receipt.kind,
    enterPresses: receipt.enterPresses,
    screenHash: renderScreenHash(receipt.screenHash),
  };
  if ("draft" in receipt) {
    const { id, text, isScrolledPastStart } = receipt.draft;
    return { ...result, draft: { id, text, scrolledPastStart: isScrolledPastStart } };
  }
  return result;
}

async function runSubmitDraft(context: DraftSubmitContext, args: SubmitDraftArguments): Promise<VerbReply> {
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
  const receipt = await features.draftSubmit.submitDraft({ seat: seat.value, draft: args.draft });
  if (!receipt.ok) {
    return { kind: "refused", failure: draftFailureOf(receipt.error, args.seat) };
  }
  return { kind: "reply", result: resultOf(receipt.value) };
}

/**
 * The draft submit's block: a look at the text already in a seat's input box, and Enter pressed at most once on the
 * text a look reported. It needs whether a seat is a shell or a pipe seat, which it refuses before it reads anything,
 * and the draft submit itself.
 */
interface DraftSubmitVerbPorts {
  readonly seats: { isShellSeat(seat: SeatName): boolean; isPipeSeat(seat: SeatName): boolean };
  readonly draftSubmit: {
    submitDraft(request: DraftSubmitRequest): Promise<Result<DraftSubmitReceipt, DraftSubmitFailure>>;
  };
}

/** The draft submit's verbs, keyed by the protocol table's names. */
interface DraftSubmitVerbs {
  readonly submitDraft: VerbHandler<SubmitDraftArguments, VerbReply>;
}

function draftSubmitVerbs(features: DraftSubmitVerbPorts): DraftSubmitVerbs {
  return { submitDraft: handlerOf(features, { run: runSubmitDraft }) };
}

export type { DraftSubmitVerbPorts, DraftSubmitVerbs };
export { draftFailureOf, draftSubmitVerbs };
