import { reorderQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/** Retain all controls in order. Waiting messages yield to the chosen message, even across a
 * settings boundary. Never move a Stop receipt or a withdrawal past it. */
function clearPathForUrgent(state: AcpSessionState, barrier: number): number {
  const before = state.queuedActions.slice(0, barrier);
  const waiting = new Set(
    before.filter(
      (entry) =>
        entry.kind === "user" &&
        state.stoppedMessages?.has(entry.uuid) !== true &&
        !state.cancellingMessageUuids.has(entry.uuid),
    ),
  );
  if (waiting.size === 0) {
    return barrier;
  }
  const kept = before.filter((action) => !waiting.has(action));
  reorderQueue(state, [...kept, ...waiting, ...state.queuedActions.slice(barrier)]);
  return kept.length;
}

export { clearPathForUrgent };
