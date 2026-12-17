import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * What Desktop is told once the last card it was asked is settled, however it was settled: answered, cancelled,
 * timed out, dropped by a mode, or closed by the person typing. A card says `requires_action`; once none is open the
 * session is `running` only while there is work something certain will end, a person's turn or a turn `agy` began on
 * its own, and `idle` otherwise. A card asked while nothing ran leaves nothing running when it is settled.
 */

/** Tells Desktop the session's state now that no card is open; says nothing while one still is. */
function tellCardsSettled(state: AcpSessionState): void {
  const { live } = state;
  if (live === undefined || state.isClosed || state.pendingPermissions.size > 0) {
    return;
  }
  let value: "running" | "idle" = "idle";
  if (state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true) {
    value = "running";
  }
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, value),
  );
}

export { tellCardsSettled };
