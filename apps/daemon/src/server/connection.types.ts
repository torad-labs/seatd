import type { Principal } from "#kernel/principal.ts";

/**
 * The limits the connection machine decides by. The composition root passes the protocol's values:
 * 32 unauthenticated connections, a 5 s auth deadline, a 5 min idle lease
 * (`server/SocketServer.kt:88-91`).
 */
export interface ConnectionLimits {
  readonly maxUnauthenticatedConnections: number;
  readonly authDeadlineMs: number;
  readonly idleTimeoutMs: number;
}

/** The verbs that turn a connection into a stream (`SocketServer.kt:1111-1120`). */
export type StreamingVerb = "attach" | "subscribe" | "watch" | "subscribeEvents";

/** Why a token frame was refused (`SocketServer.kt:1517-1531`). */
export type TokenRefusal = "invalidToken" | "alreadyConnected";

/** A server-side cap the connection broke. Each destroys it (docs/agent-integration.md, limits). */
export type ConnectionLimit =
  | "inboundBudget"
  | "outboundBuffer"
  | "framesPerChunk"
  | "pendingFrames"
  | "frameSize"
  | "incompleteFrame";

export type TokenOutcome =
  | { readonly kind: "resolved"; readonly principal: Principal; readonly token: string }
  | { readonly kind: "refused"; readonly refusal: TokenRefusal };

export type ConnectionState =
  | { readonly kind: "accepting" }
  | { readonly kind: "preAuth"; readonly limits: ConnectionLimits }
  /**
   * `isVerbRunning` holds while an authorized verb's handler runs. Verbs run one at a time, and the
   * connection is not idle while it waits on the daemon's answer, so the idle lease stays suspended
   * until `verbSettled`.
   */
  | {
      readonly kind: "authenticated";
      readonly limits: ConnectionLimits;
      readonly principal: Principal;
      readonly isVerbRunning: boolean;
    }
  | {
      readonly kind: "streaming";
      readonly limits: ConnectionLimits;
      readonly principal: Principal;
      readonly isVerbRunning: boolean;
    }
  /** Ending. Every frame is ignored. Holds whether the slot of an unauthenticated peer is still taken. */
  | { readonly kind: "closing"; readonly hasUnauthenticatedSlot: boolean }
  | { readonly kind: "closed" };

export type ConnectionInput =
  | {
      readonly kind: "accepted";
      /** Connections already accepted and not yet authenticated, this one not counted. */
      readonly unauthenticatedConnections: number;
      readonly limits: ConnectionLimits;
    }
  /** The first frame, resolved by the token service. */
  | { readonly kind: "tokenFrame"; readonly outcome: TokenOutcome }
  /** A later frame, with the authorization decision already taken. */
  | { readonly kind: "verbFrame"; readonly verb: string; readonly isAuthorized: boolean }
  /**
   * The `startStream` effect registered an observer on this connection. Only now is the connection
   * streaming and exempt from the idle lease (`SocketServer.kt:1255-1257,1499-1501`).
   */
  | { readonly kind: "observerRegistered" }
  /**
   * The `startStream` effect registered nothing: the seat is missing, the viewport is invalid or the
   * observer cap is reached. The handler has replied already (`SocketServer.kt:1214-1225,1435-1456`).
   */
  | { readonly kind: "observerRegistrationFailed" }
  /**
   * The authorized verb's handler finished: its reply, refusal or stream acknowledgement is queued,
   * or the connection ended under it. A streaming verb's handler feeds its registration outcome first.
   */
  | { readonly kind: "verbSettled" }
  /**
   * The service wrote to the socket. `isAccepted` is whether the transport took the bytes, which a
   * write under backpressure still does; a write that throws is not accepted
   * (`SocketServer.kt:293-299,1055-1059`).
   */
  | { readonly kind: "outboundActivity"; readonly isAccepted: boolean }
  | { readonly kind: "authDeadline" }
  | { readonly kind: "idleDeadline" }
  | { readonly kind: "lastObserverGone" }
  | { readonly kind: "tokenRevoked" }
  | { readonly kind: "limitExceeded"; readonly limit: ConnectionLimit }
  | { readonly kind: "socketClosed" };

export type ConnectionEffect =
  | { readonly kind: "holdUnauthenticatedSlot" }
  | { readonly kind: "releaseUnauthenticatedSlot" }
  | { readonly kind: "armAuthDeadline"; readonly ms: number }
  | { readonly kind: "cancelAuthDeadline" }
  | { readonly kind: "armIdleLease"; readonly ms: number }
  | { readonly kind: "suspendIdleLease" }
  /** One live connection per token, so a replayed token is refused (`SocketServer.kt:1520-1537`). */
  | { readonly kind: "bindSession"; readonly principal: Principal; readonly token: string }
  | { readonly kind: "sendHello" }
  /** Reply `PRINCIPAL_DENIED` with the refusal's reason, then end the socket. */
  | { readonly kind: "refuseToken"; readonly refusal: TokenRefusal }
  /** Reply `BACKEND_DENIED`, "authenticated idle timeout" (`SocketServer.kt:273`). */
  | { readonly kind: "sendIdleTimeout" }
  | { readonly kind: "endSocket" }
  | { readonly kind: "destroy" }
  | { readonly kind: "dispatch"; readonly verb: string }
  /**
   * Run the streaming verb's handler, which tries to register an observer on this connection. The
   * service feeds back exactly one of `observerRegistered` and `observerRegistrationFailed`.
   */
  | { readonly kind: "startStream"; readonly verb: StreamingVerb }
  /**
   * An observer registered after the connection was released has no owner and nothing will release it
   * with the connection. Release it. The legacy never does: its close cleanup runs once
   * (`SocketServer.kt:1007-1008`).
   */
  | { readonly kind: "releaseLateObserver" }
  /** Reply with the authorization refusal for this verb. */
  | { readonly kind: "refuseVerb"; readonly verb: string }
  /** Release observers, the session binding and the timers, and the unauthenticated slot if held. */
  | { readonly kind: "releaseConnection"; readonly hasUnauthenticatedSlot: boolean }
  | {
      readonly kind: "rejected";
      readonly event: ConnectionInput["kind"];
      readonly state: ConnectionState["kind"];
    };

export interface ConnectionTransition {
  readonly state: ConnectionState;
  readonly effects: readonly ConnectionEffect[];
}
