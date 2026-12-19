import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SubmitArguments } from "@seatd/protocol/verbs-seat-input";
import { invalidSeatNameFailure, renderScreenHash } from "@seatd/protocol/wire-refusals";
import type { Result } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SubmitFailure, SubmitReceipt } from "./submit.service.ts";

type SubmitContext = VerbContext<SubmitVerbPorts>;

async function runSubmit(context: SubmitContext, args: SubmitArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  if (features.seats.isPipeSeat(seat.value)) {
    return { kind: "refused", failure: pipeSeatSubmitFailure(seat.value) };
  }
  if (features.seats.isShellSeat(seat.value)) {
    return { kind: "refused", failure: shellSeatFailure() };
  }
  const receipt = await features.submit.submit(seat.value, args.text);
  if (!receipt.ok) {
    return { kind: "refused", failure: submitFailureOf(receipt.error, args.seat) };
  }
  const result: JsonObject = {
    submitted: receipt.value.outcome.kind === "submitted",
    attempts: receipt.value.outcome.attempts,
    screenHash: renderScreenHash(receipt.value.screenHash),
  };
  return { kind: "reply", result };
}

function submitFailureOf(failure: SubmitFailure, seat: string): WireFailure {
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
    // Keys the terminal took before this write stay typed, so the reply never says nothing was sent.
    return {
      code: "BACKEND_DENIED",
      reason: `submit refused: the terminal of seat ${seat} did not take input (${failure.reason}); keys sent before this one may already be in its input`,
    };
  }
  // `submit/ClosedLoop.kt`: the `require` falls through to `errorCodeFor`, which maps it to
  // `SPAWN_FAILED`. This contradicts the earlier MALFORMED note; kept as the code does.
  return {
    code: "SPAWN_FAILED",
    reason: "submit text must not contain the bracketed-paste END marker ([201~)",
  };
}

/** The shell-seat wall in front of submit (`server/ShellSeatSubmitWall.kt:31-32`). */
function shellSeatFailure(): WireFailure {
  return {
    code: "BACKEND_DENIED",
    reason:
      "submit refused: this seat's provider is a login shell, not an agent harness — submit types text and presses Enter, which a shell EXECUTES",
  };
}

/** A pipe seat has no screen to type into: its input belongs to the program that started it (32-pipe-seats.md). */
function pipeSeatSubmitFailure(seat: SeatName): WireFailure {
  return {
    code: "BACKEND_DENIED",
    reason: `submit refused: seat ${seat} is a pipe seat, whose input and output belong to the program that started it`,
  };
}

/**
 * The submit block: text typed into a seat and confirmed on its screen. It needs the closed loop, and
 * whether a seat runs a login shell, which submit refuses before it types.
 */
interface SubmitVerbPorts {
  readonly seats: { isShellSeat(seat: SeatName): boolean; isPipeSeat(seat: SeatName): boolean };
  readonly submit: { submit(seat: SeatName, text: string): Promise<Result<SubmitReceipt, SubmitFailure>> };
}

/** The submit block's verbs, keyed by the protocol table's names. */
interface SubmitVerbs {
  readonly submit: VerbHandler<SubmitArguments, VerbReply>;
}

function submitVerbs(features: SubmitVerbPorts): SubmitVerbs {
  return { submit: handlerOf(features, { run: runSubmit }) };
}

export type { SubmitVerbPorts, SubmitVerbs };
export { submitFailureOf, submitVerbs };
