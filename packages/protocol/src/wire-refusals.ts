import type { WireFailure } from "./protocol-result.ts";

/** The radix the wire writes a screen hash in. */
const HEX_RADIX = 16;

/** The one text for a seat's name that is taken, which a launcher that picked the name itself reads to pick again. */
function alreadyLiveFailure(seat: string): WireFailure {
  return { code: "SPAWN_FAILED", reason: `seat already spawned: ${seat}` };
}

/**
 * A refusal a seat launch can meet, which `spawn` and the lifecycle verbs that spawn from a declaration
 * answer alike, so a full host or an untrusted provider reads the same whichever verb met it.
 */
export type LaunchRefusal =
  | { readonly kind: "shuttingDown" }
  | { readonly kind: "alreadyLive"; readonly seat: string }
  | { readonly kind: "labelTaken"; readonly label: string }
  | { readonly kind: "capacityExhausted"; readonly detail: string }
  | { readonly kind: "providerUntrusted"; readonly detail: string }
  | { readonly kind: "launchFailed"; readonly reason: string }
  /** A cap the launch asked of its seat above the most the daemon allows a seat (28-seat-groups.md). */
  | { readonly kind: "capAboveCeiling"; readonly reason: string }
  /** A cap the launch asked of its seat that this host's containment cannot hold. */
  | { readonly kind: "capNotHeld"; readonly reason: string };

/** Whether a launch was refused because another seat holds the name `seat`. */
export function isNameTakenRefusal(refusal: { error: string; reason: string }, seat: string): boolean {
  const taken = alreadyLiveFailure(seat);
  return refusal.error === taken.code && refusal.reason === taken.reason;
}

export function launchRefusalOf(failure: LaunchRefusal): WireFailure {
  switch (failure.kind) {
    // `server/Dispatch.kt:620`.
    case "shuttingDown":
      return { code: "BACKEND_DENIED", reason: "daemon shutting down" };
    // `server/Dispatch.kt:547`.
    case "alreadyLive":
      return alreadyLiveFailure(failure.seat);
    // The port's text: the legacy has no episode-label check; episodes add it.
    case "labelTaken":
      return { code: "SPAWN_FAILED", reason: `episode label already in use: ${failure.label}` };
    case "capacityExhausted":
      return { code: "BACKEND_DENIED", reason: failure.detail };
    case "providerUntrusted":
      return { code: "SPAWN_FAILED", reason: failure.detail };
    case "launchFailed":
      return { code: "SPAWN_FAILED", reason: failure.reason };
    case "capAboveCeiling":
    case "capNotHeld":
      return { code: "BACKEND_DENIED", reason: failure.reason };
    default: {
      const unreachable: never = failure;
      throw new Error(`unreachable launch refusal ${JSON.stringify(unreachable)}`);
    }
  }
}

/*
 * The refusals more than one block answers with, written once so their texts never drift apart. A block
 * maps its own feature's failures to the wire itself and takes these for the cases it shares with others
 * (03-layers-and-boundaries.md, Errors). Reason texts the legacy owns are quoted beside its pointer.
 */

/** A screen read on a seat with no screen (`server/Dispatch.kt`, screen reads). */
export function screenGoneFailure(seat: string): WireFailure {
  return { code: "UNKNOWN_SEAT", reason: `no screen for seat: ${seat}` };
}

/** A write, canonical resize or signal on a seat with no process (`server/Dispatch.kt:1110`). */
export function seatUnknownFailure(seat: string): WireFailure {
  return { code: "UNKNOWN_SEAT", reason: `unknown seat: ${seat}` };
}

/** Any end of the seat whose program is the daemon asked for it, which would be ending itself. */
export function seatRunsDaemonFailure(seat: string): WireFailure {
  return {
    code: "BACKEND_DENIED",
    reason: `seat ${seat} runs this daemon, which never ends itself: stop the daemon instead`,
  };
}

/** A wire seat that is not a canonical name. The port's text. */
export function invalidSeatNameFailure(raw: string): WireFailure {
  return { code: "UNKNOWN_SEAT", reason: `unknown seat: ${raw}` };
}

/** A u32 screen hash as the hex the wire carries (05-ports.md, Screen). */
export function renderScreenHash(hash: number): string {
  // A one-element Uint32Array wraps the number to unsigned 32 bits the way the wire's hash needs.
  const [unsigned] = Uint32Array.of(hash);
  return (unsigned ?? 0).toString(HEX_RADIX);
}
