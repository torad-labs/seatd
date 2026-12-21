import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * The one writer of the translator's queue (`AcpSessionState.queuedActions`): what waits for `agy`, in the order it
 * will be given. The session holds the queue read-only; the writable array behind it is kept here, so the compiler
 * refuses any other way to change it. Where an action goes is decided by its own rules (a mode barrier, Send now's
 * place, the send order of refused steers); what may change the queue is only these operations, by family:
 *
 *   admission     admitToQueue           new work joins, at its decided place
 *   promotion     reorderQueue           the same members in a new order: nothing joins or leaves
 *   revision      reviseQueued           one waiting action replaced by its revision, in its place
 *   withdrawal    withdrawFromQueue      taken out without being given (cancelled, dropped, read already)
 *                 withdrawQueuedWhere
 *   handoff       takeFromQueue          taken out to be given to `agy` or served
 *                 takeQueuedWhere
 *                 putBackInQueue         taken but not given, so it waits again at its decided place
 *
 * Withdrawal and handoff remove alike; they are named apart so each caller says which happened. An action is found
 * by identity, never by a copy, so a revision made while a caller awaited is still the action it names.
 */

type Queue = AcpSessionState["queuedActions"];

/** The writable array behind each session's queue, found by the read-only view the session holds. */
const WRITABLE = new WeakMap<Queue, QueuedAction[]>();

function refuseWrite(): never {
  throw new TypeError("the translator's queue changes only through acp-scheduler.service.ts");
}

/**
 * What the session holds: a live view of its queue that reads like the array and refuses every write, so neither a
 * cast nor `Object.assign` nor an array method borrowed by `call` reaches the array behind it.
 */
const READ_ONLY: ProxyHandler<QueuedAction[]> = {
  set: refuseWrite,
  defineProperty: refuseWrite,
  deleteProperty: refuseWrite,
  setPrototypeOf: refuseWrite,
  preventExtensions: refuseWrite,
};

/** A session's queue, empty, which only this file can change. */
function createQueue(): Queue {
  const queue: QueuedAction[] = [];
  const view: Queue = new Proxy(queue, READ_ONLY);
  WRITABLE.set(view, queue);
  return view;
}

function writableOf(state: Pick<AcpSessionState, "queuedActions">): QueuedAction[] {
  const queue = WRITABLE.get(state.queuedActions);
  if (queue === undefined) {
    throw new Error("the session's queue was not made by createQueue");
  }
  return queue;
}

/** New work joins the queue at `place.at`, its end when no place is given. */
function admitToQueue(
  state: Pick<AcpSessionState, "queuedActions">,
  action: QueuedAction,
  place?: { readonly at: number },
): void {
  const queue = writableOf(state);
  queue.splice(place?.at ?? queue.length, 0, action);
}

/**
 * The queue's members in `order`, which must hold exactly the members waiting now: a promotion moves work, it never
 * admits or drops any. An order that is not the same members is refused and changes nothing.
 */
function reorderQueue(
  state: Pick<AcpSessionState, "queuedActions">,
  order: readonly QueuedAction[],
): boolean {
  const queue = writableOf(state);
  if (order.length !== queue.length) {
    return false;
  }
  // Each place in `order` must name a member not named before; a hole names none.
  const unplaced = new Set(queue);
  for (const action of order) {
    if (!unplaced.delete(action)) {
      return false;
    }
  }
  for (const [at, action] of order.entries()) {
    queue[at] = action;
  }
  return true;
}

/** Replaces the waiting `current` with its revision `next`, in its place; false when `current` no longer waits. */
function reviseQueued(
  state: Pick<AcpSessionState, "queuedActions">,
  current: QueuedAction,
  next: QueuedAction,
): boolean {
  const queue = writableOf(state);
  const at = queue.indexOf(current);
  if (at < 0) {
    return false;
  }
  queue[at] = next;
  return true;
}

function removeOne(state: Pick<AcpSessionState, "queuedActions">, action: QueuedAction): boolean {
  const queue = writableOf(state);
  const at = queue.indexOf(action);
  if (at < 0) {
    return false;
  }
  queue.splice(at, 1);
  return true;
}

function removeWhere(
  state: Pick<AcpSessionState, "queuedActions">,
  isRemoved: (action: QueuedAction) => boolean,
): QueuedAction[] {
  const queue = writableOf(state);
  const removed = queue.filter(isRemoved);
  if (removed.length === 0) {
    return removed;
  }
  // Compacted in place, so no depth of queue is passed as arguments.
  const gone = new Set(removed);
  let kept = 0;
  for (const action of queue) {
    if (!gone.has(action)) {
      queue[kept] = action;
      kept += 1;
    }
  }
  queue.length = kept;
  return removed;
}

/** Takes `action` out without giving it to `agy`; false when it no longer waits. */
function withdrawFromQueue(state: Pick<AcpSessionState, "queuedActions">, action: QueuedAction): boolean {
  return removeOne(state, action);
}

/** Takes out, without giving them to `agy`, the waiting actions `isWithdrawn` names, and returns them in order. */
function withdrawQueuedWhere(
  state: Pick<AcpSessionState, "queuedActions">,
  isWithdrawn: (action: QueuedAction) => boolean,
): QueuedAction[] {
  return removeWhere(state, isWithdrawn);
}

/** Takes `action` out to give it to `agy` or serve it; false when it no longer waits. */
function takeFromQueue(state: Pick<AcpSessionState, "queuedActions">, action: QueuedAction): boolean {
  return removeOne(state, action);
}

/** Takes out, to give them to `agy`, the waiting actions `isTaken` names, and returns them in order. */
function takeQueuedWhere(
  state: Pick<AcpSessionState, "queuedActions">,
  isTaken: (action: QueuedAction) => boolean,
): QueuedAction[] {
  return removeWhere(state, isTaken);
}

/** A message taken out but not given to `agy` waits again, at `place.at`. */
function putBackInQueue(
  state: Pick<AcpSessionState, "queuedActions">,
  entry: QueuedUserAction,
  place: { readonly at: number },
): void {
  const queue = writableOf(state);
  queue.splice(place.at, 0, entry);
}

/**
 * An active turn owns the drain, but a request at the head of the queue no longer has any earlier prompt to wait for:
 * a mode change begins, and a request its route can serve now is served, as it would be had it come now. Nothing
 * queued behind such a request waits for the turn's end because of it.
 */
function releaseReadyHead(state: AcpSessionState): void {
  while (state.isTurnRunning && !state.isClosed) {
    const [head] = state.queuedActions;
    if (head?.kind !== "control" || head.serving !== undefined) {
      return;
    }
    if (head.beginMode === undefined) {
      if (!state.serveReadyControl(head)) {
        return;
      }
    } else {
      takeFromQueue(state, head);
      head.beginMode();
    }
  }
}

export {
  admitToQueue,
  createQueue,
  putBackInQueue,
  releaseReadyHead,
  reorderQueue,
  reviseQueued,
  takeFromQueue,
  takeQueuedWhere,
  withdrawFromQueue,
  withdrawQueuedWhere,
};
