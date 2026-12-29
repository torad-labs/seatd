import { INBOX_HOLD, type InboxRequest } from "@seatd/protocol/inbox";
import { createPendingActions, type PendingActions } from "./pending-actions.service.ts";
import { cancelOf, nowOf, resumePromotions, stopOf, stopTaskOf } from "./pipe-queue-actions.service.ts";
import { advanceQueuedNow } from "./pipe-queue-advance.service.ts";
import { look } from "./pipe-queue-look.service.ts";
import { newMessage, restoreMessages } from "./pipe-queue-message.service.ts";
import { confirmAtExit, refusal } from "./pipe-queue-session.service.ts";
import type { PipeMessage, PipeQueueDeps, PipeState } from "./pipe-queue-state.service.ts";
import { holdWaiting, newMessageTargetOf, sendOne, waitingOrder } from "./pipe-queue-write.service.ts";
import { pending, status } from "./turn-queue-actions.service.ts";
import { admitLine } from "./turn-queue-admission.service.ts";
import { endOpenMessage } from "./turn-queue-answers.service.ts";
import { isQueueActive } from "./turn-queue-marks.service.ts";
import {
  cancelDeadline,
  type QueuePass,
  RETRY_MS,
  sharedCalls,
  startPass,
} from "./turn-queue-passes.service.ts";
import { acceptsRequest } from "./turn-queue-request.service.ts";
import type { InboxFollower, QueueRequest, StoredIdentity, TurnQueue } from "./turn-queue-state.service.ts";

/** How long a launcher may take to its first poll before a message that waits for it says so. */
const FIRST_POLL_WINDOW_MS = 10_000;

/**
 * Whether the seat's launcher can take no line now. It may ask again as long as the seat runs, so what waits is held,
 * and says so once the launcher has been silent for longer than a start takes.
 */
function waitsForLauncher(state: PipeState): boolean {
  const silence = state.session.launcherRefusal?.(state.seat);
  if (silence === undefined) {
    return state.session.isTargetPending?.(state.seat) === true;
  }
  if (state.clock.monotonicMs() >= state.launcherWaitUntil) {
    holdWaiting(state, { reason: silence.failureKind, detail: silence.reason });
  }
  return true;
}

/** Writes every waiting message, one after another, those sent ahead first, until one cannot be handed over. */
async function sendAll(state: PipeState): Promise<void> {
  const [next] = waitingOrder(state);
  if (next === undefined || !isQueueActive(state) || waitsForLauncher(state)) {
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
  await advanceQueuedNow(state);
  await sendAll(state);
  if (isQueueActive(state)) {
    look(state);
    resumePromotions(state);
  }
}

/** How often the transcript is read while a cancel is judged: the program acts on one within milliseconds. */
const CANCEL_LOOK_MS = 50;

function evidenceDelay(message: PipeMessage, now: number): number {
  const times = [message.unconfirmedUntil, message.cancel?.judgeAt];
  if (message.queuedSince !== undefined) {
    times.push(message.queuedSince + message.queuedAfterMs);
  }
  let delay = RETRY_MS;
  for (const at of times) {
    if (at !== undefined && at > now) {
      delay = Math.min(delay, at - now);
    }
  }
  return delay;
}

/** Only an outstanding transcript, not a registered pipe, needs sampling. File appenders
 * have no event on this port. Never step over an earlier receipt or cancellation deadline. */
function nextPipeLook(state: PipeState): number {
  const now = state.clock.now();
  let delay = Number.POSITIVE_INFINITY;
  for (const message of state.messages) {
    if (message.phase === "waiting") {
      const until = state.launcherWaitUntil - state.clock.monotonicMs();
      if (until > 0 && state.session.launcherRefusal?.(state.seat)) {
        delay = Math.min(delay, until);
      } else if (message.hold?.reason !== INBOX_HOLD.launcherNotAsking) {
        delay = Math.min(delay, RETRY_MS);
      }
    }
    if (message.phase === "inSession" || message.phase === "cancelling") {
      delay = Math.min(delay, evidenceDelay(message, now));
    }
  }
  return delay;
}

const PASS: QueuePass<PipeState> = {
  nextDelay: nextPipeLook,
  failure: "the pipe inbox could not take a message in",
  run: pass,
};

function kick(state: PipeState): void {
  startPass(state, PASS);
}

/** After the settle window only the outstanding scoped verdict keeps its observation deadline. */
function lookSoon(state: PipeState): void {
  if (state.cancelLook !== undefined) {
    return;
  }
  state.cancelLook = state.clock.setTimer(CANCEL_LOOK_MS, (): void => {
    state.cancelLook = undefined;
    const now = state.clock.now();
    const needsLook = state.messages.some(
      ({ cancel, target }) =>
        cancel !== undefined && (target?.cancelScope === undefined || now < cancel.judgeAt),
    );
    if (state.isEnded || !needsLook) {
      return;
    }
    kick(state);
    lookSoon(state);
  });
}

/** A message line: stored and accepted when its id is new, replayed or refused to that connection when it is not. */
function admit(
  state: PipeState,
  request: Extract<InboxRequest, { kind: "message" }>,
  follower: InboxFollower,
): void {
  const { target, targetGeneration } = newMessageTargetOf(state);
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
        promoted: state.byId.get(request.id),
        answer: nowOf(state, request.id),
        afterwards: kickAfter,
      });
      return;
    case "stop":
      actions.answerLater({ follower, asked: { stop: true }, answer: stopOf(state), afterwards: kickAfter });
      return;
    case "stopTask":
      actions.answerLater({
        follower,
        asked: { stopTask: request.task },
        answer: stopTaskOf(state, request.task),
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
    confirmAtExit(state, message);
    const { cancel, nowAsker } = message;
    endOpenMessage(state, message, reason);
    message.phase = "done";
    message.cancel = undefined;
    message.nowAsker = undefined;
    cancel?.answer(refusal(message.cancelIntent, message.id, { reason }));
    nowAsker?.answer(refusal("now", message.id, { reason }));
  }
  queue.actions.ended(reason);
}

function stopLooking(state: PipeState): void {
  state.isEnded = true;
  cancelDeadline(state);
  if (state.cancelLook !== undefined) {
    state.clock.clearTimer(state.cancelLook);
    state.cancelLook = undefined;
  }
}

function createPipeQueue(deps: PipeQueueDeps): TurnQueue {
  const { waiting = [], ...live } = deps;
  const state: PipeState = {
    ...live,
    closingReader: live.session.closingReader(live.seat),
    launcherWaitUntil: deps.clock.monotonicMs() + FIRST_POLL_WINDOW_MS,
    messages: [],
    byId: new Map(),
    seatFollowers: new Set(),
    busy: undefined,
    isDirty: false,
    deadline: undefined,
    isEnded: false,
    isDetached: false,
    writing: Promise.resolve(),
    mark: undefined,
    cancelLook: undefined,
    lookSoon: (): void => lookSoon(state),
  };
  restoreMessages(state, waiting);
  const queue: PipeQueueParts = { state, actions: createPendingActions(state) };
  return {
    ...sharedCalls(state, () => kick(state)),
    receive: (request: QueueRequest, follower: InboxFollower): void => {
      if (acceptsRequest({ state, follower }, request)) {
        receive(queue, request, follower);
      }
    },
    ready: (): void => {
      if (
        !state.isEnded &&
        state.isReady() &&
        state.messages.some(
          (m) =>
            m.phase === "waiting" ||
            m.phase === "sending" ||
            (m.phase === "inSession" && (m.shouldRetryPromotion || m.shouldInterrupt)),
        )
      ) {
        kick(state);
      }
    },
    seatEnded: (reason: string): void => seatEnded(queue, reason),
    detach: (): void => {
      state.isDetached = true;
      stopLooking(state);
      queue.actions.drop();
    },
  };
}

export { CANCEL_LOOK_MS, createPipeQueue };
