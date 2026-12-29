import { newSeatNameRefusalReason, type SeatName } from "#kernel/seat-name.ts";
import type { CorruptDeclaration } from "./declaration.types.ts";
import type { SeatGone, SeatStartFailure } from "./seat-control.port.ts";

type DeclarationsFailure =
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "unknownSeat"; readonly seat: SeatName }
  | { readonly kind: "declarationExists"; readonly seat: SeatName }
  | SeatStartFailure
  | SeatGone;

/** The row was undeclared before the seat was admitted: recover skips the seat, and a verb says so. */
interface Undeclared {
  readonly kind: "undeclared";
}

/** A start failure as one line, for the `failed` list of `recover`. */
function startFailureReason(failure: DeclarationsFailure): string {
  switch (failure.kind) {
    case "alreadyLive":
      return "seat already spawned";
    case "notDeclared":
      return "not declared";
    case "labelTaken":
      return `label taken: ${failure.label}`;
    case "capacityExhausted":
    case "providerUntrusted":
      return failure.detail;
    case "resumeRefused":
    case "launchFailed":
    case "malformed":
    case "capAboveCeiling":
    case "capNotHeld":
      return failure.reason;
    case "shuttingDown":
      return "shutting down";
    case "nameRefused":
      return newSeatNameRefusalReason(failure.refusal);
    case "declarationExists":
      return `declaration already exists: ${failure.seat}`;
    case "unknownSeat":
    case "seatGone":
      return `seat ${failure.seat} is gone`;
    default: {
      const unreachable: never = failure;
      throw new Error(`unhandled declarations failure: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** A verb's answer when the seat it was starting was undeclared before it was admitted. */
function undeclaredFailure(seat: SeatName, verb: "start" | "resume" | "restart"): DeclarationsFailure {
  return {
    kind: "launchFailed",
    reason: `seat ${seat} was undeclared while ${verb} waited to start it; nothing was started`,
  };
}

/** What a start that waited to be admitted answers: an undeclared row is said so, any other failure stands. */
function admissionFailure(
  failure: DeclarationsFailure | Undeclared,
  verb: { readonly seat: SeatName; readonly name: "start" | "resume" | "restart" },
): DeclarationsFailure {
  if (failure.kind === "undeclared") {
    return undeclaredFailure(verb.seat, verb.name);
  }
  return failure;
}

function corruptFailure(corrupt: CorruptDeclaration): {
  readonly kind: "malformed";
  readonly reason: string;
} {
  return {
    kind: "malformed",
    reason: `declaration for ${corrupt.seat} is corrupt: ${corrupt.reason}; undeclare it to repair`,
  };
}

export type { DeclarationsFailure, Undeclared };
export { admissionFailure, corruptFailure, startFailureReason };
