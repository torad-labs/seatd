import type { InboxActionAnswer, InboxAnswer } from "@seatd/protocol/inbox";
import { deliver } from "./turn-queue-answers.service.ts";
import type { AnsweredMessage, AnsweringState, InboxFollower } from "./turn-queue-state.service.ts";

/** The action a connection asked for, named as its answer names it, so the queue's end can refuse it in kind. */
type AskedAction =
  | { readonly cancel: string }
  | { readonly now: string }
  | { readonly stop: true }
  | { readonly stopTask: string };

interface PendingAction {
  cleanup?(): void;
  readonly follower: InboxFollower;
  readonly asked: AskedAction;
}

/** One action taken: who asked, what, the answer it will come to, and what runs once that answer is written. */
interface ActionTaken {
  readonly follower: InboxFollower;
  readonly asked: AskedAction;
  readonly answer: Promise<InboxActionAnswer>;
  readonly promoted?: AnsweredMessage | undefined;
  afterwards?(): void;
}

/**
 * The actions (`cancel`, `now`, `stop`, `stopTask`) a seat's queue has taken and not yet answered. Each is answered
 * once: with what it came to, or, when the queue ends first, refused with the end's reason at that moment. The socket
 * ends its connections right after the queue ends, so an answer that waited for the action's own promise would reach
 * a connection already ended; what the action comes to after the end is not written.
 */
interface PendingActions {
  answerLater(action: ActionTaken): void;
  /** The queue ended: every action not yet answered is refused with `reason`, written before this returns. */
  ended(reason: string): void;
  drop(): void;
}

const ACTION_FAILED_REASON = "action-failed";

function errorDetailOf(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "the inbox action failed unexpectedly";
}

function refusalOf(asked: AskedAction, reason: string, detail?: string): InboxActionAnswer {
  return { ...asked, receipt: "refused", reason, ...(detail !== undefined && { detail }) };
}

// A write or a place at the front is not intake. Bound the action connection, not delivery.
const NOW_REPLY_MS = 5000;

function followPromotion(
  state: AnsweringState,
  pending: Set<PendingAction>,
  action: PendingAction,
  message: AnsweredMessage,
): void {
  const finish = (answer: InboxActionAnswer): void => {
    if (pending.delete(action)) {
      action.cleanup?.();
      deliver(state, action.follower, answer);
    }
  };
  const now = message.id;
  const watcher: InboxFollower = {
    write(answer: InboxAnswer): void {
      if (answer.receipt === "entered") {
        finish({ now, receipt: "done" });
      } else if (answer.receipt === "refused" || answer.receipt === "uncertain") {
        finish({ now, receipt: "refused", reason: answer.reason, detail: answer.detail });
      } else if (answer.receipt === "handled-at-desk" || answer.receipt === "cancelled") {
        finish({ now, receipt: "refused", reason: "already-final" });
      }
    },
  };
  message.followers.add(watcher);
  const timer = state.clock.setTimer(NOW_REPLY_MS, () => finish({ now, receipt: "queued" }));
  action.cleanup = (): void => {
    message.followers.delete(watcher);
    state.clock.clearTimer(timer);
  };
}

async function answerWhenDecided(
  state: AnsweringState,
  pending: Set<PendingAction>,
  taken: ActionTaken,
): Promise<void> {
  const action: PendingAction = { follower: taken.follower, asked: taken.asked };
  pending.add(action);
  if (taken.promoted !== undefined && taken.promoted.status !== "entered") {
    followPromotion(state, pending, action, taken.promoted);
  }
  try {
    const answer = await taken.answer;
    if (pending.has(action) || answer.receipt === "queued") {
      taken.afterwards?.();
    }
    if (
      answer.receipt !== "refused" &&
      action.cleanup !== undefined &&
      taken.promoted?.status !== "entered"
    ) {
      return;
    }
    if (pending.delete(action)) {
      action.cleanup?.();
      deliver(state, action.follower, answer);
    }
  } catch (error) {
    state.logger.error("the inbox queue could not answer an action", { seat: state.seat, error });
    if (pending.delete(action)) {
      action.cleanup?.();
      deliver(state, action.follower, refusalOf(action.asked, ACTION_FAILED_REASON, errorDetailOf(error)));
    }
  }
}

function createPendingActions(state: AnsweringState): PendingActions {
  const pending = new Set<PendingAction>();
  return {
    answerLater: (taken: ActionTaken): void => {
      void answerWhenDecided(state, pending, taken).catch((error: unknown) => {
        state.logger.error("pending inbox action handler failed unexpectedly", { seat: state.seat, error });
      });
    },
    drop: (): void => {
      for (const action of pending) {
        action.cleanup?.();
      }
      pending.clear();
    },
    ended: (reason: string): void => {
      const unanswered = [...pending];
      pending.clear();
      for (const action of unanswered) {
        action.cleanup?.();
        deliver(state, action.follower, refusalOf(action.asked, reason));
      }
    },
  };
}

export { createPendingActions, NOW_REPLY_MS, type PendingActions };
