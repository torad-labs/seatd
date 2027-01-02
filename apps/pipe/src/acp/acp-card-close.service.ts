import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";

/*
 * The one place a card enters or leaves the open set, however it closes: answered, refused, typed over, withdrawn by
 * `agy`, lost with `agy`, aborted, or refused once Desktop's input closed. The session holds its open
 * cards read-only (`AcpSessionState.pendingPermissions`); the writable map behind them is kept here, so the compiler
 * refuses any other way in or out, and the ast-grep rule `cards-leave-from-one-place` refuses what the type cannot say.
 * A message waits for the cards (`nextRunnableActionIndex`, `steerableHead`), so once the last one closes the session
 * wakes what waits: a message joins the running turn, a turn ready to end ends, and the runner takes the next action.
 * It wakes once the closing caller's own work is done, so nothing starts in the middle of it.
 */

type OpenCards = AcpSessionState["pendingPermissions"];

/** The writable map behind each session's open cards. */
const WRITABLE = new WeakMap<OpenCards, Map<string, PendingPermission>>();

/**
 * What the session reads of its cards: only the reading methods, frozen, so no cast reaches the writable map; even
 * `forEach` hands its callback this view as the map.
 */
function readOnlyViewOf(cards: Map<string, PendingPermission>): OpenCards {
  const view: OpenCards = Object.freeze({
    get size(): number {
      return cards.size;
    },
    get: (questionId: string): PendingPermission | undefined => cards.get(questionId),
    has: (questionId: string): boolean => cards.has(questionId),
    entries: (): MapIterator<[string, PendingPermission]> => cards.entries(),
    keys: (): MapIterator<string> => cards.keys(),
    values: (): MapIterator<PendingPermission> => cards.values(),
    forEach: (each: (pending: PendingPermission, questionId: string, map: OpenCards) => void): void => {
      for (const [questionId, pending] of cards) {
        each(pending, questionId, view);
      }
    },
    [Symbol.iterator]: (): MapIterator<[string, PendingPermission]> => cards[Symbol.iterator](),
  });
  return view;
}

/** A session's open cards, empty, which only this file can change. */
function createOpenCards(): OpenCards {
  const cards = new Map<string, PendingPermission>();
  const view = readOnlyViewOf(cards);
  WRITABLE.set(view, cards);
  return view;
}

function writableOf(state: Pick<AcpSessionState, "pendingPermissions">): Map<string, PendingPermission> {
  const cards = WRITABLE.get(state.pendingPermissions);
  if (cards === undefined) {
    throw new Error("the session's open cards were not made by createOpenCards");
  }
  return cards;
}

/** A session setting can wait beside a turn. Only cards holding a call or a Stop hold input. */
function hasBlockingCard(state: Pick<AcpSessionState, "pendingPermissions">): boolean {
  return [...state.pendingPermissions.values()].some(
    (card) => card.kind !== "own_question" || !card.isPersistent,
  );
}

/** Opens the card `questionId`, which then holds the messages waiting behind it until it closes. */
function openCard(
  state: Pick<AcpSessionState, "pendingPermissions">,
  questionId: string,
  pending: PendingPermission,
): void {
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
  if (!hasBlockingCard(state)) {
    queueMicrotask((): void => {
      if (!(hasBlockingCard(state) || state.isClosed)) {
        state.wakeAfterCards();
      }
    });
  }
  return pending;
}

export { closeCard, createOpenCards, hasBlockingCard, openCard };
