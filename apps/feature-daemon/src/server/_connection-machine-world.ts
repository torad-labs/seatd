import type { Principal } from "#kernel/principal.ts";
import type {
  ConnectionEffect,
  ConnectionInput,
  ConnectionLimits,
  ConnectionState,
} from "./connection.types.ts";

const TOKEN_LENGTH = 64;
const limits: ConnectionLimits = {
  maxUnauthenticatedConnections: 32,
  authDeadlineMs: 5000,
  idleTimeoutMs: 300_000,
};

export interface Row {
  readonly name: string;
  readonly from: ConnectionState;
  readonly event: ConnectionInput;
  readonly to: ConnectionState;
  readonly effects: readonly ConnectionEffect[];
}

export const MAX_UNAUTHENTICATED_CONNECTIONS: number = limits.maxUnauthenticatedConnections;
export const principal: Principal = { kind: "host" };
export const token = "a".repeat(TOKEN_LENGTH);

export const accepting: ConnectionState = { kind: "accepting" };
export const preAuth: ConnectionState = { kind: "preAuth", limits };
export const authenticated: ConnectionState = {
  kind: "authenticated",
  limits,
  principal,
  isVerbRunning: false,
};
/** Authenticated with a verb's handler still running: the idle lease is held until it settles. */
export const answering: ConnectionState = { kind: "authenticated", limits, principal, isVerbRunning: true };
export const streaming: ConnectionState = { kind: "streaming", limits, principal, isVerbRunning: false };
export const streamingAnswering: ConnectionState = {
  kind: "streaming",
  limits,
  principal,
  isVerbRunning: true,
};
export const closingFromPreAuth: ConnectionState = { kind: "closing", hasUnauthenticatedSlot: true };
export const closingAfterAuth: ConnectionState = { kind: "closing", hasUnauthenticatedSlot: false };
export const closed: ConnectionState = { kind: "closed" };

export const accepted = (unauthenticatedConnections: number): ConnectionInput => ({
  kind: "accepted",
  unauthenticatedConnections,
  limits,
});
export const verb = (name: string, isAuthorized = true): ConnectionInput => ({
  kind: "verbFrame",
  verb: name,
  isAuthorized,
});
export const observerRegistered: ConnectionInput = { kind: "observerRegistered" };
export const observerRegistrationFailed: ConnectionInput = { kind: "observerRegistrationFailed" };
export const verbSettled: ConnectionInput = { kind: "verbSettled" };
export const outbound = (isAccepted: boolean): ConnectionInput => ({ kind: "outboundActivity", isAccepted });
export const resolvedToken: ConnectionInput = {
  kind: "tokenFrame",
  outcome: { kind: "resolved", principal, token },
};
export const rearm: ConnectionEffect = { kind: "armIdleLease", ms: 300_000 };
export const suspend: ConnectionEffect = { kind: "suspendIdleLease" };
export const destroy: ConnectionEffect = { kind: "destroy" };
