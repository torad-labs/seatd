import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";

/*
 * The one place a card enters or leaves the open set, however it closes: answered, refused, typed over, withdrawn by
 * `agy`, lost with `agy`, timed out or aborted, or refused once Desktop's input closed. The session holds its open
 * cards read-only (`AcpSessionState.pendingPermissions`); the writable map behind them is kept here, so the compiler
 * refuses any other way in or out, and the ast-grep rule `cards-leave-from-one-place` refuses what the type cannot say.
 * A message waits for the cards (`nextRunnableActionIndex`, `steerableHead`), so once the last one closes the session
 * wakes what waits: a message joins the running turn, a turn ready to end ends, and the runner takes the next action.
 * It wakes once the closing caller's own work is done, so nothing starts in the middle of it.
 */

type OpenCards = AcpSessionState["pendingPermissions"];

/** The writable map behind each session's open cards. */
const WRITABLE = new WeakMap<OpenCards, Map<string, PendingPermission>>();

/** A session's open cards, empty, which only this file can change. */
function createOpenCards(): OpenCards {
  const cards = new Map<string, PendingPermission>();
  WRITABLE.set(cards, cards);
  return cards;
}

function writableOf(state: AcpSessionState): Map<string, PendingPermission> {
  const cards = WRITABLE.get(state.pendingPermissions);
  if (cards === undefined) {
    throw new Error("the session's open cards were not made by createOpenCards");
  }
  return cards;
}

/** Opens the card `questionId`, which then holds the messages waiting behind it until it closes. */
function openCard(state: AcpSessionState, questionId: string, pending: PendingPermission): void {
  writableOf(state).set(questionId, pending);
}

/** Takes the card `questionId` out of the open set, if it is open there, and wakes what waits once none is. */
function closeCard(state: AcpSessionState, questionId: string): PendingPermission | undefined {
  const cards = writableOf(state);
  const pending = cards.get(questionId);
  if (pending === undefined) {
    return undefined;
  }
  cards.delete(questionId);
  if (cards.size === 0) {
    queueMicrotask((): void => {
      if (cards.size === 0 && !state.isClosed) {
        state.wakeAfterCards();
      }
    });
  }
  return pending;
}

export { closeCard, createOpenCards, openCard };
