import type {
  DeliveryEvent,
  DeliveryState,
  DeliveryStateKind,
  DeliveryTransition,
} from "./delivery.types.ts";

const TERMINAL: ReadonlySet<DeliveryStateKind> = new Set(["confirmed", "unverifiable", "failed"]);

function isTerminal(kind: DeliveryStateKind): boolean {
  return TERMINAL.has(kind);
}

function rejected(state: DeliveryState, event: DeliveryEvent): DeliveryTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

function failed(reason: string): DeliveryState {
  return { kind: "failed", reason };
}

function fromQueued(state: DeliveryState, event: DeliveryEvent): DeliveryTransition {
  if (event.kind === "actuationStarted") {
    return { state: { kind: "actuating" }, effects: [] };
  }
  return rejected(state, event);
}

function fromActuating(state: DeliveryState, event: DeliveryEvent): DeliveryTransition {
  if (event.kind === "actuationUncertain") {
    return { state: { kind: "unverifiable" }, effects: [] };
  }
  if (event.kind === "actuationDeferred") {
    return { state: { kind: "queued" }, effects: [] };
  }
  if (event.kind === "actuationOk") {
    return { state: { kind: "actuated" }, effects: [] };
  }
  if (event.kind === "actuationRefused") {
    return { state: failed(event.reason), effects: [] };
  }
  return rejected(state, event);
}

function fromActuated(state: DeliveryState, event: DeliveryEvent): DeliveryTransition {
  if (event.kind === "tooShort") {
    if (event.isSubmitSeen) {
      return { state: { kind: "confirmed" }, effects: [] };
    }
    return { state: { kind: "unverifiable" }, effects: [] };
  }
  if (event.kind === "providerNotConfirmable") {
    return { state: { kind: "unverifiable" }, effects: [] };
  }
  if (event.kind === "transcriptMatch") {
    return { state: { kind: "confirmed" }, effects: [] };
  }
  if (event.kind === "confirmExpired") {
    return { state: { kind: "unverifiable" }, effects: [] };
  }
  return rejected(state, event);
}

/**
 * The pure delivery machine (docs/cli-reference.md §4.2). Every row of the state table is a test.
 * Pure: no clock, no I/O, no randomness. Total: every state handles every event, rejections stay.
 */
export function transitionDelivery(state: DeliveryState, event: DeliveryEvent): DeliveryTransition {
  if (state.kind === "unverifiable" && event.kind === "lateNativeTranscriptMatch") {
    return { state: { kind: "confirmed" }, effects: [] };
  }
  if (isTerminal(state.kind)) {
    return rejected(state, event);
  }

  if (event.kind === "seatGone") {
    return { state: failed("seat gone"), effects: [] };
  }

  switch (state.kind) {
    case "queued":
      return fromQueued(state, event);
    case "actuating":
      return fromActuating(state, event);
    case "actuated":
      return fromActuated(state, event);
    default:
      return rejected(state, event);
  }
}
