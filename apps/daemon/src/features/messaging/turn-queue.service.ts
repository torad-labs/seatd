import { INBOX_ACTION_REFUSAL, INBOX_HOLD, INBOX_REFUSAL, type InboxRequest } from "@seatd/protocol/inbox";
import type { TimerId } from "#kernel/clock.port.ts";
import { squeezed } from "#kernel/input-box.ts";
import { createPendingActions, type PendingActions } from "./pending-actions.service.ts";
import type { StoredTurnMessage, TerminalFacts } from "./turn-inbox.types.ts";
import { aheadOf, cancel, pending, sendNow, status, stop } from "./turn-queue-actions.service.ts";
import { admitLine } from "./turn-queue-admission.service.ts";
import { deliver } from "./turn-queue-answers.service.ts";
import { drivePass, endUnfinished } from "./turn-queue-entry.service.ts";
import {
  cancelDeadline,
  type QueuePass,
  RETRY_MS,
  sharedCalls,
  startPass,
} from "./turn-queue-passes.service.ts";
import { identityOf, restoreAnswers } from "./turn-queue-rebuild.service.ts";
import { acceptsRequest } from "./turn-queue-request.service.ts";
import type {
  InboxFollower,
  QueuedMessage,
  QueueRequest,
  QueueState,
  StoredIdentity,
  TurnQueue,
  TurnQueueDeps,
} from "./turn-queue-state.service.ts";
import { isWatching, watchBox, watchDelay } from "./turn-queue-watch.service.ts";

/** A held screen changes by frame event. A quiet screen needs one independent look after Enter
 * and the final evidence deadline. A failed write or unreachable holder needs a retry. */
function nextTerminalLook(state: QueueState): number | undefined {
  const now = state.clock.now();
  let delay = Number.POSITIVE_INFINITY;
  if (state.hasWatchFailure) {
    delay = RETRY_MS;
  }
  for (const message of state.messages) {
    if (message.status === "waiting") {
      const reason = message.hold?.reason;
      if (
        reason === undefined ||
        reason === INBOX_HOLD.terminalUnreachable ||
        reason === INBOX_REFUSAL.storeFailed
      ) {
        delay = Math.min(delay, RETRY_MS);
      }
    }
    if (message.isWatched && message.status === "entered" && message.boxClearedAt === undefined) {
      delay = Math.min(delay, watchDelay(now - message.watchFrom));
    }
  }
  if (Number.isFinite(delay)) {
    return delay;
  }
  return undefined;
}

/** One pass over the queue and one look at the box. */
const PASS: QueuePass<QueueState> = {
  nextDelay: nextTerminalLook,
  failure: "the turn queue could not take a message in",
  run: async (state: QueueState): Promise<void> => {
    await drivePass(state);
    await watchBox(state);
  },
};

function kick(state: QueueState): void {
  startPass(state, PASS);
}

/** A time the queue keeps as 0 while it has none, as its row keeps it: absent. */
function whenSet(at: number): number | undefined {
  if (at === 0) {
    return undefined;
  }
  return at;
}

/** What a terminal message's row keeps of its seam. */
function terminalFactsOf(message: QueuedMessage): TerminalFacts {
  return {
    kind: "terminal",
    nowOrder: message.nowOrder,
    isInterrupted: message.isInterrupted,
    typedPieces: message.typedPieces,
    attempts: message.attempts,
    typingAt: message.typingAt,
    enterAt: message.enterAt,
    watchFrom: whenSet(message.watchFrom),
    boxClearedAt: message.boxClearedAt,
  };
}

function newMessage(
  request: Extract<InboxRequest, { kind: "message" }>,
  stored: StoredIdentity,
): QueuedMessage {
  const message: QueuedMessage = {
    id: request.id,
    text: request.text,
    from: request.from,
    stored,
    finalAt: undefined,
    squeezed: squeezed(request.text),
    status: "waiting",
    answers: [],
    followers: new Set(),
    hold: undefined,
    nowOrder: 0,
    isInterrupted: false,
    typedPieces: 0,
    isWatched: false,
    watchFrom: 0,
    boxClearedAt: undefined,
    attempts: 0,
    typingAt: undefined,
    enterAt: undefined,
    seam: (): TerminalFacts => terminalFactsOf(message),
  };
  return message;
}

/** A message line: stored and accepted when its id is new, replayed or refused to that connection when it is not. */
function admit(
  state: QueueState,
  request: Extract<InboxRequest, { kind: "message" }>,
  follower: InboxFollower,
): void {
  const message = admitLine(
    state,
    { request, follower },
    {
      ahead: aheadOf(state),
      create: (stored: StoredIdentity): QueuedMessage => newMessage(request, stored),
    },
  );
  if (message === undefined) {
    return;
  }
  // His words are private: the log names the seat, the id and who sent it, never the text.
  state.logger.info("inbox message taken", { seat: state.seat, id: message.id, from: message.from });
  kick(state);
}

/** One seat's queue: its state, and the actions it has taken and not yet answered. */
interface TurnQueueParts {
  readonly state: QueueState;
  readonly actions: PendingActions;
}

function receive(queue: TurnQueueParts, request: QueueRequest, follower: InboxFollower): void {
  const { state, actions } = queue;
  switch (request.kind) {
    case "message":
      admit(state, request, follower);
      return;
    case "status":
      status(state, request.id, follower);
      return;
    case "pending":
      pending(state, follower);
      return;
    case "cancel":
      actions.answerLater({
        follower,
        asked: { cancel: request.id },
        answer: cancel(state, request.id),
        afterwards: (): void => kick(state),
      });
      return;
    case "now":
      // The pass starts once the message is at the head, never before.
      actions.answerLater({
        follower,
        asked: { now: request.id },
        answer: sendNow(state, request.id),
        afterwards: (): void => kick(state),
      });
      return;
    case "stop":
      actions.answerLater({ follower, asked: { stop: true }, answer: stop(state) });
      return;
    case "stopTask":
      deliver(state, follower, {
        stopTask: request.task,
        receipt: "refused",
        reason: INBOX_ACTION_REFUSAL.noTaskStop,
        detail: "this session runs in a terminal, and one of its tasks can only be stopped there",
      });
      return;
    default: {
      const unreachable: never = request;
      throw new Error(`unreachable inbox request ${JSON.stringify(unreachable)}`);
    }
  }
}

function seedWaiting(state: QueueState, rows: readonly StoredTurnMessage[]): void {
  for (const row of rows) {
    const facts = row.seam;
    if (facts.kind !== "terminal") {
      throw new Error("a terminal queue cannot restore a pipe row");
    }
    const message = newMessage(
      { kind: "message", id: row.id, text: row.text, from: row.sender },
      identityOf(row),
    );
    if (restoreAnswers(message, { row, logger: state.logger })) {
      message.nowOrder = facts.nowOrder;
      message.isInterrupted = facts.isInterrupted;
      message.typedPieces = facts.typedPieces;
      message.attempts = facts.attempts;
      state.nowCount = Math.max(state.nowCount, message.nowOrder);
      state.messages.push(message);
      state.byId.set(message.id, message);
    }
  }
}

/** Coalesce a redraw burst outside the renderer. Socket actions already arriving in this turn
 * can take back a partial paste before its newly clear box causes entry to resume. */
function inputReady(state: QueueState): () => void {
  const needsInput = (): boolean =>
    state.messages.some(
      (m) => m.status === "waiting" || m.status === "entering" || m.status === "afterEnter",
    );
  let timer: TimerId | undefined;
  state.lifetime.signal.addEventListener(
    "abort",
    () => {
      cancelDeadline(state);
      if (timer !== undefined) {
        state.clock.clearTimer(timer);
      }
    },
    { once: true },
  );
  return (): void => {
    const watch = isWatching(state) && !state.busy;
    if (state.isEnded || timer !== undefined || !(needsInput() || watch)) {
      return;
    }
    timer = state.clock.setTimer(0, (): void => {
      timer = undefined;
      // A redraw from our own paste is not a later observation of an idle, cleared turn.
      if (state.isReady() && (needsInput() || (watch && isWatching(state)))) {
        kick(state);
      }
    });
  };
}

/** One seat's in-memory queue of messages, entered one at a time through the TurnEntry port. */
function createTurnQueue(deps: TurnQueueDeps): TurnQueue {
  const { waiting, ...live } = deps;
  const state: QueueState = {
    ...live,
    messages: [],
    byId: new Map(),
    seatFollowers: new Set(),
    busy: undefined,
    isDirty: false,
    deadline: undefined,
    isEnded: false,
    isDetached: false,
    lifetime: new AbortController(),
    nowCount: 0,
    hasWatchFailure: false,
  };
  seedWaiting(state, waiting ?? []);
  const queue: TurnQueueParts = { state, actions: createPendingActions(state) };
  return {
    ...sharedCalls(state, () => kick(state)),
    receive: (request: QueueRequest, follower: InboxFollower): void => {
      if (acceptsRequest({ state, follower }, request)) {
        receive(queue, request, follower);
      }
    },
    ready: inputReady(state),
    seatEnded: (reason: string): void => {
      state.isEnded = true;
      // Before any message is answered from the close, so no entry can type once it has been.
      state.lifetime.abort();
      endUnfinished(state, reason);
      // Before the socket ends its connections, so every action still waiting is answered on them.
      queue.actions.ended(reason);
    },
    detach: (): void => {
      state.isDetached = true;
      state.isEnded = true;
      state.lifetime.abort();
      queue.actions.drop();
    },
  };
}

export { createTurnQueue };
