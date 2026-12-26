import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { GuardViolation } from "@seatd/protocol/frame-guard";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { RealmRefusal } from "@seatd/protocol/verb-spec";
import type { Denial } from "#features/access/authorization.types.ts";
import type { GridSizeFailure } from "#kernel/grid-size.ts";
import type { TokenRefusal } from "./connection.types.ts";
import { guardReasonOf } from "./guard-reason.policy.ts";

/**
 * The one place that chooses wire codes (09-wire-protocol.md, error codes). Every refusal the
 * server answers passes through here, so a code never drifts from its reason. Reason texts that
 * the legacy owns are quoted beside the legacy pointer; texts the port owns say so.
 */

export function tokenRefusalFailure(refusal: TokenRefusal): WireFailure {
  if (refusal === "alreadyConnected") {
    // `server/SocketServer.kt:1531`.
    return { code: "PRINCIPAL_DENIED", reason: "token already has an active connection" };
  }
  // `server/SocketServer.kt:1518`.
  return { code: "PRINCIPAL_DENIED", reason: REFUSAL_REASON.invalidToken };
}

/**
 * Every refusal authorization gives is a principal's. A verb the table does not name never reaches
 * authorization: it is answered by `unknownVerbFailure`.
 */
export function denialFailure(
  denial: Denial,
  reason: string,
  options?: { readonly realmRefusal?: RealmRefusal | undefined },
): WireFailure {
  switch (denial) {
    case "hostOnly":
    case "seatOnly":
    case "outsideAttachVerbs":
    case "attachOtherSeat":
    case "realmDenied":
      return {
        code: "PRINCIPAL_DENIED",
        reason,
        ...(options?.realmRefusal !== undefined && { realmRefusal: options.realmRefusal }),
      };
    default: {
      const unreachable: never = denial;
      throw new Error(`unknown denial ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * A verb the table never named, refused past the guard (the authorization branch,
 * `server/Dispatch.kt`): the guard itself answers `MALFORMED` through `guardFailure`, since
 * `server/FrameGuard.kt:131-135` rejects the unknown verb before authorization
 * (`server/SocketServer.kt:1084-1101`). The port's text: the guard only reports the violation kind.
 */
export function unknownVerbFailure(verb: string): WireFailure {
  return { code: "BACKEND_DENIED", reason: `${verb} is not a registered verb` };
}

export function guardFailure(violation: GuardViolation, verb: string): WireFailure {
  return { code: "MALFORMED", reason: guardReasonOf(violation, verb) };
}

/** Every other verb is refused while quiesced (`server/Dispatch.kt:60`), but for word of handed work (`VerbHandler`). */
export function quiesceGateFailure(): WireFailure {
  return { code: "BACKEND_DENIED", reason: REFUSAL_REASON.quiesced };
}

/** Spawns once the daemon closed admission. The port's text. */
export function spawnAdmissionFailure(): WireFailure {
  return { code: "BACKEND_DENIED", reason: REFUSAL_REASON.spawnAdmissionClosed };
}

/** The `quiesce` verb when the daemon was not serving. The port's text. */
export function quiesceRefusedFailure(state: string): WireFailure {
  return { code: "BACKEND_DENIED", reason: `daemon is ${state}: quiesce refused` };
}

/** A stream the seat cannot take: the events cap (`server/SocketServer.kt:1224,1443`). */
export function observerCapFailure(seat: string, isViewport: boolean): WireFailure {
  if (isViewport) {
    // `server/Dispatch.kt:1530`.
    return { code: "BACKEND_DENIED", reason: `screen observer cap reached: ${seat}` };
  }
  return { code: "BACKEND_DENIED", reason: `observer cap reached: ${seat}` };
}

/** The reply to an idle connection (`server/SocketServer.kt:273`). */
export function idleTimeoutFailure(): WireFailure {
  return { code: "BACKEND_DENIED", reason: REFUSAL_REASON.idleTimeout };
}

/** One validator for every wire-supplied grid; every failure is `MALFORMED`. The port's text. */
export function gridFailureOf(failure: GridSizeFailure): WireFailure {
  return { code: "MALFORMED", reason: describeGridFailure(failure) };
}

export function describeGridFailure(failure: GridSizeFailure): string {
  switch (failure.kind) {
    case "notANumber":
      return `grid ${failure.axis} is not a number`;
    case "notFinite":
      return `grid ${failure.axis} is not finite`;
    case "notWhole":
      return `grid ${failure.axis} is not a whole number`;
    case "outOfRange":
      return `grid ${failure.axis} is outside ${failure.min}..${failure.max}`;
    case "tooManyCells":
      return `grid holds more than ${failure.maxCells} cells`;
    default: {
      const unreachable: never = failure;
      throw new Error(`unreachable grid failure ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * A bug or broken infrastructure that threw past the feature boundary
 * (`03-layers-and-boundaries.md`, `server/Dispatch.kt:293`): the connection logs the cause and
 * answers `SPAWN_FAILED` on every verb until protocol 2
 * (`13-decisions-and-open-questions.md:123`). The reply carries no internals; the log carries the
 * cause. There is no `INTERNAL` code on the wire.
 */
export function infrastructureFailure(): WireFailure {
  return { code: "SPAWN_FAILED", reason: "internal error" };
}

/**
 * A reply too large for one frame (`MAX_FRAME_BYTES`). It is answered in the reply's place with the
 * code `infrastructureFailure` uses, since protocol 1 has no other code for an internal failure, and
 * the connection stays up. The port's text.
 */
export function replyTooLargeFailure(): WireFailure {
  return { code: "SPAWN_FAILED", reason: "reply too large for one frame" };
}
