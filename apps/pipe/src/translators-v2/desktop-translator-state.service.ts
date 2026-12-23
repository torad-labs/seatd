import { sessionStateFrame } from "./desktop-translator.policy.ts";
import type { DesktopHost, SessionStateTold } from "./desktop-translator.types.ts";

/* The state Desktop shows a session in: waiting for the person while a card is open, running while a turn is. */

function stateOf(host: DesktopHost): SessionStateTold {
  if (host.openCards.size > 0) {
    return "requires_action";
  }
  if (host.activeTurn !== undefined) {
    return "running";
  }
  return "idle";
}

/** Tells Desktop the state the session is in now, unless it was told so last. */
function tellState(host: DesktopHost, isWaking = false): string[] {
  let state = stateOf(host);
  if (isWaking && state === "idle") {
    state = "running";
  }
  if (host.toldState === state) {
    return [];
  }
  host.toldState = state;
  return [sessionStateFrame(host.sessionId, state, { uuid: host.nextUuid() })];
}

export { tellState };
