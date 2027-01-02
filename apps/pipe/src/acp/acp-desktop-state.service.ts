import { hasBlockingCard } from "./acp-card-close.service.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isShownRunning } from "./acp-turn-progress.service.ts";

/*
 * What Claude Desktop is told the session is doing, from the session itself, never from the site that tells it: a card
 * open is `requires_action`; else a person's turn or a turn `agy` began on its own open is `running`; else `idle`. Every
 * change the translator makes to any of these tells Desktop through `tellSessionState`, and only this file writes the
 * frame (`ast-grep/rules/session-state-told-once.yml`), so a new card, turn or Stop cannot tell Desktop a state of its
 * own. A state Desktop was already told is not told again.
 */

type SessionStateTold = "running" | "idle" | "requires_action";

function sessionStateOf(state: AcpSessionState): SessionStateTold {
  if (hasBlockingCard(state)) {
    return "requires_action";
  }
  if (isShownRunning(state)) {
    return "running";
  }
  return "idle";
}

/** Tells Desktop the state the session is in now, on `live`'s session (the session's own unless given). */
function tellSessionState(
  state: AcpSessionState,
  live: Pick<LiveSession, "sessionId"> | undefined = state.live,
): void {
  if (live === undefined) {
    return;
  }
  const value = sessionStateOf(state);
  if (state.toldSessionState === value) {
    return;
  }
  state.toldSessionState = value;
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, value),
  );
}

/**
 * The action runner is done with a message. A turn that ended without a result, its message given back, left Desktop
 * told it runs; that message may then be answered with no turn begun, as when no `agy` can be opened to run it, so what
 * Desktop was told is put right here, `agy` open or not. While such a message still waits, its turn is open for Desktop.
 */
function tellStateAfterMessage(state: AcpSessionState): void {
  const isOwedAgain = state.queuedActions.some(
    (action) => action.kind === "user" && action.isGivenAgain === true,
  );
  if (state.isClosed || state.toldSessionState === undefined || isOwedAgain) {
    return;
  }
  tellSessionState(state, state.live ?? { sessionId: state.resumeSessionId ?? state.earlySessionId });
}

export type { SessionStateTold };
export { tellSessionState, tellStateAfterMessage };
