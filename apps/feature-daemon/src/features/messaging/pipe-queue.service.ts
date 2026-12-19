import type { InboxRequest } from "@seatd/protocol/inbox";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import { createPendingActions, type PendingActions } from "./pending-actions.service.ts";
import { cancelOf, nowOf, stopOf } from "./pipe-queue-actions.service.ts";
import { look } from "./pipe-queue-look.service.ts";
import { refusal } from "./pipe-queue-session.service.ts";
import {
  type PipeMessage,
  type PipeQueueDeps,
  type PipeState,
  pipeFactsOf,
} from "./pipe-queue-state.service.ts";
import { admissionTargetOf } from "./pipe-queue-targets.policy.ts";
import { sendOne, waitingOrder } from "./pipe-queue-write.service.ts";
import type { PipeFacts, StoredTurnMessage } from "./turn-inbox.types.ts";
import { pending, status } from "./turn-queue-actions.service.ts";
import { admitLine } from "./turn-queue-admission.service.ts";
import { deliver, endOpenMessage } from "./turn-queue-answers.service.ts";
import { forgetOver, identityOf, restoreAnswers } from "./turn-queue-rebuild.service.ts";
import { acceptsRequest, type QueueRequest } from "./turn-queue-request.service.ts";
import type { InboxFollower, StoredIdentity, TurnQueue } from "./turn-queue-state.service.ts";

/** A launcher whose stdin closed before its first poll may still have a running program. */
const FIRST_POLL_WINDOW_MS = 10_000;

/** Writes every waiting message, one after another, those sent ahead first, until one cannot be handed over. */
async function sendAll(state: PipeState): Promise<void> {
  const [next] = waitingOrder(state);
  if (
    next === undefined ||
    state.isEnded ||
    state.isCurrent?.() === false ||
    state.session.isTargetPending?.(state.seat) === true ||
    (state.clock.monotonicMs() < state.launcherWaitUntil && state.session.isReady?.(state.seat) === false)
  ) {
    return;
  }
  if (await sendOne(state, next)) {
    await sendAll(state);
  }
}

/** One pass: every waiting message is written, then the transcript is read for every message in the session. */
async function pass(state: PipeState): Promise<void> {
  if (state.isEnded || !state.isReady()) {
    return;
  }
  await sendAll(state);
  if (!state.isEnded && state.isCurrent?.() !== false) {
    look(state);
  }
}

async function runUntilQuiet(state: PipeState): Promise<void> {
  state.isDirty = false;
  await pass(state);
  if (state.isDirty) {
    await runUntilQuiet(state);
  }
}

/** How often the transcript is read while a cancel is judged: the program acts on one within milliseconds. */
const CANCEL_LOOK_MS = 50;

/** Starts a pass unless one runs, which then runs again when it ends. Nothing here rejects. */
function kick(state: PipeState): void {
  if (state.busy !== undefined) {
    state.isDirty = true;
    return;
  }
  state.busy = runUntilQuiet(state)
    .catch((error: unknown): void => {
      state.logger.error("the pipe inbox could not take a message in", { seat: state.seat, error });
    })
    .finally((): void => {
      state.busy = undefined;
    });
}

/** Reads the transcript every CANCEL_LOOK_MS while a cancel is judged, and stops once none is. */
function lookSoon(state: PipeState): void {
  if (state.cancelLook !== undefined) {
    return;
  }
  state.cancelLook = state.clock.setTimer(CANCEL_LOOK_MS, (): void => {
    state.cancelLook = undefined;
    if (state.isEnded || !state.messages.some((message) => message.cancel !== undefined)) {
      return;
    }
    kick(state);
    lookSoon(state);
  });
}

/** A new message. Its first line goes in under its `messageId`; a Send now gives it another uuid. */
function newMessage(
  request: Extract<InboxRequest, { kind: "message" }>,
  stored: StoredIdentity,
  target?: PipeTarget,
  targetGeneration?: number,
): PipeMessage {
  const message: PipeMessage = {
    id: request.id,
    text: request.text,
    from: request.from,
    stored,
    finalAt: undefined,
    uuid: stored.messageId,
    target,
    targetGeneration,
    phase: "waiting",
    status: "waiting",
    isNow: false,
    unconfirmedUntil: undefined,
    queuedSince: undefined,
    queuedAfterMs: 0,
    cancel: undefined,
    dequeue: "none",
    nowAsker: undefined,
    write: "none",
    handedAt: undefined,
    cancelIntent: "cancel",
    answers: [],
    followers: new Set(),
    hold: undefined,
    isWatched: false,
    seam: (): PipeFacts => pipeFactsOf(message),
  };
  return message;
}

/** A message line: stored and accepted when its id is new, replayed or refused to that connection when it is not. */
function admit(
  state: PipeState,
  request: Extract<InboxRequest, { kind: "message" }>,
  follower: InboxFollower,
): void {
  const { target, targetGeneration } = admissionTargetOf(state);
  const message = admitLine(
    state,
    { request, follower },
    {
      ahead: waitingOrder(state).length,
      create: (stored: StoredIdentity): PipeMessage => newMessage(request, stored, target, targetGeneration),
    },
  );
  if (message === undefined) {
    return;
  }
  // His words are private: the log names the seat, the id and who sent it, never the text.
  state.logger.info("pipe inbox message taken", { seat: state.seat, id: message.id, from: message.from });
  kick(state);
}

/** A pipe seat's queue: its state, and the actions it has taken and not yet answered. */
interface PipeQueueParts {
  readonly state: PipeState;
  readonly actions: PendingActions;
}

function receive(queue: PipeQueueParts, request: QueueRequest, follower: InboxFollower): void {
  const { state, actions } = queue;
  const kickAfter = (): void => kick(state);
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
        answer: cancelOf(state, request.id),
        afterwards: kickAfter,
      });
      return;
    case "now":
      actions.answerLater({
        follower,
        asked: { now: request.id },
        answer: nowOf(state, request.id),
        afterwards: kickAfter,
      });
      return;
    case "stop":
      actions.answerLater({ follower, asked: { stop: true }, answer: stopOf(state), afterwards: kickAfter });
      return;
    case "refused":
      deliver(state, follower, {
        id: request.id,
        receipt: "refused",
        reason: request.reason,
        detail: request.detail,
      });
      return;
    default: {
      const unreachable: never = request;
      throw new Error(`unreachable inbox request ${JSON.stringify(unreachable)}`);
    }
  }
}

function seatEnded(queue: PipeQueueParts, reason: string): void {
  const { state } = queue;
  stopLooking(state);
  for (const message of state.messages) {
    const { cancel, nowAsker } = message;
    endOpenMessage(state, message, reason);
    message.phase = "done";
    message.cancel = undefined;
    message.nowAsker = undefined;
    cancel?.answer(refusal(cancel.intent, message.id, { reason }));
    nowAsker?.answer(refusal("now", message.id, { reason }));
  }
  queue.actions.ended(reason);
}

function stopLooking(state: PipeState): void {
  state.isEnded = true;
  if (state.cancelLook !== undefined) {
    state.clock.clearTimer(state.cancelLook);
    state.cancelLook = undefined;
  }
}

function seedWaiting(state: PipeState, rows: readonly StoredTurnMessage[]): void {
  for (const row of rows) {
    if (row.seam.kind !== "pipe") {
      throw new Error("a pipe queue cannot restore a terminal row");
    }
    const message = newMessage(
      { kind: "message", id: row.id, text: row.text, from: row.sender },
      identityOf(row),
    );
    if (restoreAnswers(message, { row, logger: state.logger })) {
      message.uuid = row.seam.uuid;
      message.target = row.seam.target;
      message.targetGeneration = row.seam.targetGeneration;
      message.isNow = row.seam.isNow;
      state.messages.push(message);
      state.byId.set(message.id, message);
    }
  }
}

function createPipeQueue(deps: PipeQueueDeps): TurnQueue {
  const { waiting = [], ...live } = deps;
  const state: PipeState = {
    ...live,
    launcherWaitUntil: deps.clock.monotonicMs() + FIRST_POLL_WINDOW_MS,
    messages: [],
    byId: new Map(),
    seatFollowers: new Set(),
    busy: undefined,
    isDirty: false,
    isEnded: false,
    isDetached: false,
    writing: Promise.resolve(),
    mark: undefined,
    cancelLook: undefined,
    lookSoon: (): void => lookSoon(state),
  };
  seedWaiting(state, waiting);
  const queue: PipeQueueParts = { state, actions: createPendingActions(state) };
  return {
    receive: (request: InboxRequest, follower: InboxFollower): void => {
      if (acceptsRequest({ state, follower }, request)) {
        receive(queue, request, follower);
      }
    },
    drop: (follower: InboxFollower): void => {
      state.seatFollowers.delete(follower);
      for (const message of state.messages) {
        message.followers.delete(follower);
      }
    },
    tick: (): void => {
      if (state.isReady()) {
        kick(state);
      }
    },
    seatEnded: (reason: string): void => seatEnded(queue, reason),
    detach: (): void => {
      state.isDetached = true;
      stopLooking(state);
      queue.actions.drop();
    },
    forgetOver: (cutoff: number): void => forgetOver(state, cutoff),
    settled: async (): Promise<void> => {
      await state.busy;
    },
  };
}

export { CANCEL_LOOK_MS, createPipeQueue };
