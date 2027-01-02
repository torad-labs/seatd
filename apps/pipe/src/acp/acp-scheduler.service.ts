import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedOrigin } from "./acp-turn-steer.types.ts";
import { type OwnMessage, ownUserLine } from "./acp-user-author.policy.ts";

/*
 * The one writer of the translator's queue (`AcpSessionState.queuedActions`): what waits for `agy`, in the order it
 * will be given. The session holds the queue typed read-only; the compiler refuses a write through that type, and the
 * `queue-written-by-its-owner` rule a direct write to `queuedActions` in any other file. Where an action goes is
 * decided by its own rules (a mode barrier, Send now's place, the send order of refused steers); what may change the
 * queue is only these operations, by family:
 *
 *   admission     admitToQueue           new work joins, at its decided place
 *                 admitOwnMessage        a message the translator itself has for `agy`, at the end
 *   promotion     reorderQueue           the same members in a new order: nothing joins or leaves
 *   revision      reviseQueued           one waiting action replaced by its revision, in its place
 *   removal       removeFromQueue        taken out: given to `agy`, served, withdrawn or dropped
 *                 removeQueuedWhere
 *
 * An action taken out but not given joins again through `admitToQueue`. An action is found by identity, never by a
 * copy, so a revision made while a caller awaited is still the action it names.
 */

type Queue = AcpSessionState["queuedActions"];

/**
 * Each session's queue, as made here. The session holds it typed read-only; a cast, `Object.assign` or an array
 * method borrowed by `call` on `queuedActions` would still reach it, and the `queue-written-by-its-owner` rule refuses
 * those in every other file. It follows no alias: a copy of the reference written to is a reviewer's to catch. The
 * queue is read on every turn and stays a plain array, which reads at the engine's own speed.
 */
const WRITABLE = new WeakMap<Queue, QueuedAction[]>();

/** A session's queue, empty, which only this file can change. */
function createQueue(): Queue {
  const queue: QueuedAction[] = [];
  WRITABLE.set(queue, queue);
  return queue;
}

function writableOf(state: Pick<AcpSessionState, "queuedActions">): QueuedAction[] {
  const queue = WRITABLE.get(state.queuedActions);
  if (queue === undefined) {
    throw new Error("the session's queue was not made by createQueue");
  }
  return queue;
}

/**
 * The changes that keep their place past their serving, until `agy` takes them once its work ends
 * (`acp-served-change.service.ts`): each holds the messages after it, and no other request.
 */
const HELD_IN_PLACE = new WeakSet<QueuedAction>();

function holdInPlace(action: QueuedAction): void {
  HELD_IN_PLACE.add(action);
}

function isHeldInPlace(action: QueuedAction): boolean {
  return HELD_IN_PLACE.has(action);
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
 * The translator's own message for `agy`, in no words of the person's. `origin` says what the queued action is of,
 * for the queue's own readers; what Claude Desktop is told of its author, while the session runs and from the
 * transcript, is on the line `ownUserLine` makes.
 */
function admitOwnMessage(state: AcpSessionState, origin: QueuedOrigin, own: OwnMessage): void {
  const uuid = state.deps.uuid();
  admitToQueue(state, {
    kind: "user",
    uuid,
    isQueued: state.isTurnRunning,
    origin,
    line: ownUserLine(uuid, own),
  });
  state.kickActions();
}

/**
 * The queue's members in `order`, which holds exactly the members waiting now: a promotion moves work, it never
 * admits or drops any.
 */
function reorderQueue(state: Pick<AcpSessionState, "queuedActions">, order: readonly QueuedAction[]): void {
  const queue = writableOf(state);
  for (const [at, action] of order.entries()) {
    queue[at] = action;
  }
}

/**
 * Replaces the waiting `current` with its revision `next`, in its place; false when `current` no longer waits. The
 * revision is the same message, so a stop another message owes it (`stopsFor`) is owed to `next` from here on.
 */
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
  if (next.kind === "user") {
    for (const [place, action] of queue.entries()) {
      if (action.kind === "user" && action.stopsFor?.work === current) {
        queue[place] = { ...action, stopsFor: { ...action.stopsFor, work: next } };
      }
    }
  }
  return true;
}

/** Takes `action` out; false when it no longer waits. */
function removeFromQueue(state: Pick<AcpSessionState, "queuedActions">, action: QueuedAction): boolean {
  const queue = writableOf(state);
  const at = queue.indexOf(action);
  if (at < 0) {
    return false;
  }
  queue.splice(at, 1);
  return true;
}

/** Takes out the waiting actions `isRemoved` names, and returns them in order. */
function removeQueuedWhere(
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

/**
 * An active turn owns the drain, but a request at the head of the queue no longer has any earlier prompt to wait for:
 * a mode change begins, and a request its route can serve now is served, as it would be had it come now. Nothing
 * queued behind such a request waits for the turn's end because of it.
 */
function releaseReadyHead(state: AcpSessionState): void {
  while (state.isTurnRunning && !state.isClosed) {
    // A change that waits for the work to end holds the messages after it, never another request.
    const head = state.queuedActions.find((action) => !isHeldInPlace(action));
    if (head?.kind !== "control" || head.serving !== undefined) {
      return;
    }
    if (head.beginMode === undefined) {
      if (!state.serveReadyControl(head)) {
        return;
      }
    } else {
      removeFromQueue(state, head);
      head.beginMode();
    }
  }
}

export {
  admitOwnMessage,
  admitToQueue,
  createQueue,
  holdInPlace,
  isHeldInPlace,
  releaseReadyHead,
  removeFromQueue,
  removeQueuedWhere,
  reorderQueue,
  reviseQueued,
};
