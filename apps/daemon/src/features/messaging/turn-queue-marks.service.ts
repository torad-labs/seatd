import type { TurnEntryAnswer } from "./turn-entry.port.ts";
import { emitStored } from "./turn-queue-answers.service.ts";
import type { QueuedMessage, QueueState } from "./turn-queue-state.service.ts";
import { keep, STORE_FAILED } from "./turn-queue-store.service.ts";

/** Whether the entry began typing: its `entering` answer was written, so it may have gone. */
function hasStartedTyping(message: QueuedMessage): boolean {
  return message.answers.some((answer) => answer.receipt === "entering");
}

/** What an entry that raised an error came to: not known to have gone if it had begun typing, else not sent. */
function raisedAnswer(head: QueuedMessage): TurnEntryAnswer {
  if (hasStartedTyping(head)) {
    return {
      kind: "uncertain",
      reason: "entry-error",
      detail: "the entry raised an error after typing began",
    };
  }
  return {
    kind: "refused",
    reason: "entry-failed",
    detail: "the entry raised an error before anything was typed",
  };
}

/** Whether the queue still drives the seat's run its messages were sent to. */
function isQueueActive(state: { readonly isEnded: boolean; isCurrent?(): boolean }): boolean {
  return !state.isEnded && state.isCurrent?.() !== false;
}

function requireActive(state: QueueState): void {
  if (!isQueueActive(state)) {
    throw new Error("the queue no longer drives this seat");
  }
}

/**
 * Persists the `typing` mark before the first key of an attempt (and `entering` on the first).
 * A store refusal rolls back the head fields and throws to stop any key from being sent.
 */
function markTyping(state: QueueState, head: QueuedMessage): void {
  requireActive(state);
  const before = { attempts: head.attempts, typingAt: head.typingAt, enterAt: head.enterAt };
  head.attempts += 1;
  head.typingAt = state.clock.now();
  head.enterAt = undefined;
  try {
    if (hasStartedTyping(head)) {
      keep(state, head);
    } else {
      emitStored(state, head, { id: head.id, receipt: "entering" });
    }
  } catch (error) {
    Object.assign(head, before);
    throw error;
  }
}

/** The `enter` mark, stored before the one Enter. A store that refuses it leaves no mark, and the throw stops Enter. */
function markEnter(state: QueueState, head: QueuedMessage): void {
  requireActive(state);
  head.enterAt = state.clock.now();
  try {
    keep(state, head);
  } catch (error) {
    head.enterAt = undefined;
    throw error;
  }
}

interface EntryMarks {
  unstored: "typing" | "enter" | undefined;
}

/**
 * Entry stopped by an unstored mark: before `typing`, nothing was typed; before `enter`, erase the
 * unsent text in the box. Either way the message returns to waiting for the next look.
 */
async function unmarkedAnswer(
  state: QueueState,
  head: QueuedMessage,
  failed: { readonly mark: "typing" | "enter"; readonly error: unknown },
): Promise<TurnEntryAnswer> {
  state.logger.error("the turn inbox could not store an entry's mark, so no key went for it", {
    seat: state.seat,
    id: head.id,
    mark: failed.mark,
    error: failed.error,
  });
  if (failed.mark === "typing") {
    return { kind: "held", reason: STORE_FAILED, typedPieces: head.typedPieces };
  }
  try {
    const erased = await state.entry.erase(state.seat, head.text);
    if (erased.kind === "erased") {
      return { kind: "held", reason: STORE_FAILED, detail: "its words were erased from the box, unsent" };
    }
  } catch (eraseError) {
    state.logger.error("the turn inbox could not erase unsent words after a mark failed", {
      seat: state.seat,
      id: head.id,
      error: eraseError,
    });
  }
  return { kind: "held", reason: STORE_FAILED, detail: "its words are still in the box, unsent" };
}

async function enterHead(state: QueueState, head: QueuedMessage): Promise<TurnEntryAnswer> {
  const marks: EntryMarks = { unstored: undefined };
  const marked = (mark: "typing" | "enter", write: () => void): void => {
    try {
      write();
    } catch (error) {
      marks.unstored = mark;
      throw error;
    }
  };
  try {
    return await state.entry.enter(state.seat, {
      text: head.text,
      resumeAt: head.typedPieces,
      signal: state.lifetime.signal,
      isCurrent: (): boolean => isQueueActive(state),
      onTyping: (): void => marked("typing", () => markTyping(state, head)),
      onEnter: (): void => marked("enter", () => markEnter(state, head)),
    });
  } catch (error) {
    if (!isQueueActive(state)) {
      return { kind: "seatGone" };
    }
    if (marks.unstored !== undefined) {
      return await unmarkedAnswer(state, head, { mark: marks.unstored, error });
    }
    state.logger.error("the turn queue's entry raised an error", { seat: state.seat, id: head.id, error });
    return raisedAnswer(head);
  }
}

export { enterHead, isQueueActive };
