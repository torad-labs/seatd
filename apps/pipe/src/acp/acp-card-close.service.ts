import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";

/*
 * The one place a card leaves the open set, however it closes: answered, refused, typed over, withdrawn by `agy`,
 * lost with `agy`, timed out or aborted, or refused once Desktop's input closed (the ast-grep rule
 * `cards-leave-from-one-place` holds every other file to it). A message waits for the cards (`nextRunnableActionIndex`,
 * `steerableHead`), so once the last one closes the session wakes what waits: a message joins the running turn, a
 * turn ready to end ends, and the runner takes the next action. It wakes once the closing caller's own work is done,
 * so nothing starts in the middle of it.
 */

/** Takes the card `questionId` out of the open set, if it is open there, and wakes what waits once none is. */
function closeCard(state: AcpSessionState, questionId: string): PendingPermission | undefined {
  const pending = state.pendingPermissions.get(questionId);
  if (pending === undefined) {
    return undefined;
  }
  state.pendingPermissions.delete(questionId);
  if (state.pendingPermissions.size === 0) {
    queueMicrotask((): void => {
      if (state.pendingPermissions.size === 0 && !state.isClosed) {
        state.wakeAfterCards();
      }
    });
  }
  return pending;
}

export { closeCard };
