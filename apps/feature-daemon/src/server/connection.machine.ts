import type {
  ConnectionEffect,
  ConnectionInput,
  ConnectionLimits,
  ConnectionState,
  ConnectionTransition,
  TokenOutcome,
} from "./connection.types.ts";

function accepting(
  state: Extract<ConnectionState, { kind: "accepting" }>,
  event: ConnectionInput,
): ConnectionTransition {
  if (event.kind === "accepted") {
    return accept(event);
  }
  return rejected(state, event);
}

function accept(event: Extract<ConnectionInput, { kind: "accepted" }>): ConnectionTransition {
  const { limits } = event;
  if (event.unauthenticatedConnections >= limits.maxUnauthenticatedConnections) {
    return { state: { kind: "closed" }, effects: [{ kind: "destroy" }] };
  }
  return {
    state: { kind: "preAuth", limits },
    effects: [{ kind: "holdUnauthenticatedSlot" }, { kind: "armAuthDeadline", ms: limits.authDeadlineMs }],
  };
}

function preAuth(
  state: Extract<ConnectionState, { kind: "preAuth" }>,
  event: ConnectionInput,
): ConnectionTransition {
  switch (event.kind) {
    case "tokenFrame":
      return presentToken(state.limits, event.outcome);
    case "authDeadline":
      return {
        state: { kind: "closed" },
        effects: [{ kind: "destroy" }, { kind: "releaseConnection", hasUnauthenticatedSlot: true }],
      };
    case "tokenRevoked":
    // The server's close destroys every open connection through this input, one that has not
    // sent its token yet included, so the peer cannot authenticate behind a closed daemon.
    case "limitExceeded":
      return destroyed(true);
    case "socketClosed":
      return released(true);
    default:
      return rejected(state, event);
  }
}

function presentToken(limits: ConnectionLimits, outcome: TokenOutcome): ConnectionTransition {
  if (outcome.kind === "refused") {
    return {
      state: { kind: "closing", hasUnauthenticatedSlot: true },
      effects: [{ kind: "refuseToken", refusal: outcome.refusal }, { kind: "endSocket" }],
    };
  }
  return {
    state: { kind: "authenticated", limits, principal: outcome.principal, isVerbRunning: false },
    effects: [
      { kind: "cancelAuthDeadline" },
      { kind: "releaseUnauthenticatedSlot" },
      { kind: "bindSession", principal: outcome.principal, token: outcome.token },
      { kind: "sendHello" },
      { kind: "armIdleLease", ms: limits.idleTimeoutMs },
    ],
  };
}

function authenticated(
  state: Extract<ConnectionState, { kind: "authenticated" }>,
  event: ConnectionInput,
): ConnectionTransition {
  const rearm: ConnectionEffect = { kind: "armIdleLease", ms: state.limits.idleTimeoutMs };
  switch (event.kind) {
    case "verbFrame": {
      if (!event.isAuthorized) {
        return { state, effects: [rearm, { kind: "refuseVerb", verb: event.verb }] };
      }
      // The request is traffic, and the connection waits on the daemon's answer until the verb
      // settles, so the lease is held until then and re-armed from there. The connection stays
      // authenticated until an observer exists: authorization proves neither the seat, the viewport
      // nor a free observer slot.
      return {
        state: { ...state, isVerbRunning: true },
        effects: [{ kind: "suspendIdleLease" }, handlerOf(event.verb)],
      };
    }
    case "verbSettled":
      return { state: { ...state, isVerbRunning: false }, effects: [rearm] };
    case "observerRegistered":
      // The lease stays suspended past the verb now that an observer exists (`SocketServer.kt:1255-1257`).
      return {
        state: {
          kind: "streaming",
          limits: state.limits,
          principal: state.principal,
          isVerbRunning: state.isVerbRunning,
        },
        effects: [{ kind: "suspendIdleLease" }],
      };
    case "observerRegistrationFailed":
      // No observer exists, so the lease runs again once the verb settles. The handler replied
      // (`SocketServer.kt:1214-1225`).
      return { state, effects: [] };
    case "outboundActivity":
      // Replies and pushed frames count as traffic only once the transport took them (`:293-299,1055-1059`).
      // While a verb runs the lease is held, and its settling re-arms it.
      if (event.isAccepted && !state.isVerbRunning) {
        return { state, effects: [rearm] };
      }
      return { state, effects: [] };
    case "idleDeadline":
      if (state.isVerbRunning) {
        // The lease is held while a verb runs, so a deadline armed before it cannot cut it off.
        return { state, effects: [] };
      }
      return {
        state: { kind: "closing", hasUnauthenticatedSlot: false },
        effects: [{ kind: "sendIdleTimeout" }, { kind: "destroy" }],
      };
    case "tokenRevoked":
    case "limitExceeded":
      return destroyed(false);
    case "socketClosed":
      return released(false);
    default:
      return rejected(state, event);
  }
}

function streaming(
  state: Extract<ConnectionState, { kind: "streaming" }>,
  event: ConnectionInput,
): ConnectionTransition {
  switch (event.kind) {
    case "verbFrame": {
      // The idle lease stays suspended: an observer is not idle (`SocketServer.kt:262`).
      if (!event.isAuthorized) {
        return { state, effects: [{ kind: "refuseVerb", verb: event.verb }] };
      }
      return { state: { ...state, isVerbRunning: true }, effects: [handlerOf(event.verb)] };
    }
    case "verbSettled":
      return { state: { ...state, isVerbRunning: false }, effects: [] };
    case "observerRegistered":
    case "observerRegistrationFailed":
    case "outboundActivity":
      // Another observer joined, another attempt failed or a frame went out. The lease is suspended and
      // stays so while any observer is registered (`SocketServer.kt:262`), so none of them moves it.
      return { state, effects: [] };
    case "lastObserverGone":
      return lastObserverGone(state);
    case "tokenRevoked":
    case "limitExceeded":
      return destroyed(false);
    case "socketClosed":
      return released(false);
    default:
      return rejected(state, event);
  }
}

/** The lease runs again, unless a verb is still being answered: its settling re-arms it then. */
function lastObserverGone(state: Extract<ConnectionState, { kind: "streaming" }>): ConnectionTransition {
  const authenticatedState: ConnectionState = {
    kind: "authenticated",
    limits: state.limits,
    principal: state.principal,
    isVerbRunning: state.isVerbRunning,
  };
  if (state.isVerbRunning) {
    return { state: authenticatedState, effects: [] };
  }
  return { state: authenticatedState, effects: [{ kind: "armIdleLease", ms: state.limits.idleTimeoutMs }] };
}

function closing(
  state: Extract<ConnectionState, { kind: "closing" }>,
  event: ConnectionInput,
): ConnectionTransition {
  switch (event.kind) {
    case "tokenFrame":
    case "verbFrame":
      // A refused or ending connection reads no further frame as a token or a verb.
      return { state, effects: [] };
    case "authDeadline":
    case "tokenRevoked":
      // A refused peer that never closes its end is destroyed when its auth deadline fires, or
      // when the server closes first, so no socket outlives the close.
      return { state, effects: [{ kind: "destroy" }] };
    case "observerRegistered":
    case "observerRegistrationFailed":
    case "outboundActivity":
    case "verbSettled":
      // A handler or a reply that finished after the connection began ending. The close that follows
      // releases the observers, and there is no lease left to renew.
      return { state, effects: [] };
    case "socketClosed":
      return released(state.hasUnauthenticatedSlot);
    default:
      return rejected(state, event);
  }
}

function closed(
  state: Extract<ConnectionState, { kind: "closed" }>,
  event: ConnectionInput,
): ConnectionTransition {
  switch (event.kind) {
    case "socketClosed":
    case "observerRegistrationFailed":
    case "outboundActivity":
    case "verbSettled":
      // The socket's close after a destroy, and a handler or a reply that finished after the release.
      // Everything was released already, so nothing runs twice.
      return { state, effects: [] };
    case "observerRegistered":
      // The release has run, so this observer is the one thing no one else will release.
      return { state, effects: [{ kind: "releaseLateObserver" }] };
    default:
      return rejected(state, event);
  }
}

/** A streaming verb runs its handler to try to register an observer. Every other verb is dispatched. */
function handlerOf(verb: string): ConnectionEffect {
  if (verb === "attach" || verb === "subscribe" || verb === "watch" || verb === "subscribeEvents") {
    return { kind: "startStream", verb };
  }
  return { kind: "dispatch", verb };
}

function destroyed(hasUnauthenticatedSlot: boolean): ConnectionTransition {
  return { state: { kind: "closing", hasUnauthenticatedSlot }, effects: [{ kind: "destroy" }] };
}

function released(hasUnauthenticatedSlot: boolean): ConnectionTransition {
  return { state: { kind: "closed" }, effects: [{ kind: "releaseConnection", hasUnauthenticatedSlot }] };
}

function rejected(state: ConnectionState, event: ConnectionInput): ConnectionTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

/**
 * One socket connection (06-state-machines.md section 5, `server/SocketServer.kt`): a token frame
 * first, then verbs in order, a stream while an observer is registered, and an idle lease that only
 * runs while nothing streams and no verb is being answered. Traffic in either direction renews the
 * lease. A verb holds it from its arrival until it settles, so a long one such as `recover` is never
 * cut off as idle before its reply. An attach or subscribe holds it past its own run only once the
 * observer is registered, never on the request alone.
 */
export function transitionConnection(state: ConnectionState, event: ConnectionInput): ConnectionTransition {
  switch (state.kind) {
    case "accepting":
      return accepting(state, event);
    case "preAuth":
      return preAuth(state, event);
    case "authenticated":
      return authenticated(state, event);
    case "streaming":
      return streaming(state, event);
    case "closing":
      return closing(state, event);
    case "closed":
      return closed(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable connection state ${JSON.stringify(unreachable)}`);
    }
  }
}
