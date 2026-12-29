import type { DeliveryEvent, DeliveryState, DeliveryStateKind } from "./delivery.types.ts";

const TERMINAL: ReadonlySet<DeliveryStateKind> = new Set(["confirmed", "unverifiable", "failed"]);

function failed(reason: string): DeliveryState {
  return { kind: "failed", reason };
}

function fromQueued(state: DeliveryState, event: DeliveryEvent): DeliveryState {
  if (event.kind === "actuationStarted") {
    return { kind: "actuating" };
  }
  return state;
}

function fromActuating(state: DeliveryState, event: DeliveryEvent): DeliveryState {
  if (event.kind === "actuationUncertain") {
    return { kind: "unverifiable" };
  }
  if (event.kind === "actuationDeferred") {
    return { kind: "queued" };
  }
  if (event.kind === "actuationOk") {
    return { kind: "actuated" };
  }
  if (event.kind === "actuationRefused") {
    return failed(event.reason);
  }
  return state;
}

function fromActuated(state: DeliveryState, event: DeliveryEvent): DeliveryState {
  if (event.kind === "tooShort") {
    if (event.isSubmitSeen) {
      return { kind: "confirmed" };
    }
    return { kind: "unverifiable" };
  }
  if (event.kind === "providerNotConfirmable") {
    return { kind: "unverifiable" };
  }
  if (event.kind === "transcriptMatch") {
    return { kind: "confirmed" };
  }
  if (event.kind === "confirmExpired") {
    return { kind: "unverifiable" };
  }
  return state;
}

/** Whether a message is over, so nothing more is sent of it. */
export function isTerminal(kind: DeliveryStateKind): boolean {
  return TERMINAL.has(kind);
}

/**
 * The pure delivery machine (docs/cli-reference.md). Every row of the state table is a test.
 * Pure: no clock, no I/O, no randomness. Total: every state handles every event, and one it rejects leaves it as it was.
 */
export function transitionDelivery(state: DeliveryState, event: DeliveryEvent): DeliveryState {
  if (state.kind === "unverifiable" && event.kind === "lateNativeTranscriptMatch") {
    return { kind: "confirmed" };
  }
  if (isTerminal(state.kind)) {
    return state;
  }

  if (event.kind === "seatGone") {
    return failed("seat gone");
  }

  switch (state.kind) {
    case "queued":
      return fromQueued(state, event);
    case "actuating":
      return fromActuating(state, event);
    case "actuated":
      return fromActuated(state, event);
    default:
      return state;
  }
}
