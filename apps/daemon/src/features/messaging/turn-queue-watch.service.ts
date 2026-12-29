import { squeezed } from "#kernel/input-box.ts";
import type { TurnBox, TurnLook } from "./turn-entry.port.ts";
import { emit, emitAs } from "./turn-queue-answers.service.ts";
import { isQueueActive } from "./turn-queue-marks.service.ts";
import { RETRY_MS } from "./turn-queue-passes.service.ts";
import type { QueuedMessage, QueueState } from "./turn-queue-state.service.ts";
import { keepOrLog } from "./turn-queue-store.service.ts";

/**
 * How long a watch may run without a later look seeing the box clear again. A separate first
 * observation follows entry; later redraws provide evidence. A program usually clears on Enter and
 * left it empty, and every wait the profiles and lane timings name is far under it — `pasteFold.settleMs`
 * (Claude's: 150 ms) and the pipe input lane's 3 s to 6 s windows. A box that never clears is called within a
 * minute and a half, not hours (docs/harness-profiles.md).
 */
const WATCH_CONFIRMED_BOUND_MS = 90_000;

/** What the queue watches for: a message the program took that may come back, and one whose Enter met a dialog. */
function isWatching(state: QueueState): boolean {
  return state.messages.some(
    (message) => message.isWatched || message.status === "returned" || message.status === "afterEnter",
  );
}

function boxText(box: TurnBox): string {
  if (box.kind === "text") {
    return box.text;
  }
  return "";
}

/** A transient failure of a watch answer needs a later observation even on a still frame.
 * emitAs restores the previous watch. A failed receipt never puts a turn back into waiting. */
function emitWatch(
  state: QueueState,
  message: QueuedMessage,
  ...change: [QueuedMessage["status"], Parameters<typeof emitAs>[3]]
): void {
  if (!emitAs(state, message, ...change)) {
    state.hasWatchFailure = true;
  }
}

/** A message that is no longer anyone's concern: it ends, or it was taken and left the box. */
function endAtDesk(state: QueueState, message: QueuedMessage): void {
  emitWatch(state, message, "final", { id: message.id, receipt: "handled-at-desk" });
}

/**
 * Ends an entered message's watch: the seat was seen idle with an empty box, so its words are not coming back. The
 * answer says only that the watch ended, not that a turn ran; it is the last a follower reads.
 */
function settleWatch(state: QueueState, message: QueuedMessage): void {
  emitWatch(state, message, "entered", { id: message.id, receipt: "settled" });
}

/** The box holds the whole text of the message, or is scrolled and shows nothing but its end. */
function holdsMessage(box: TurnBox, message: QueuedMessage): boolean {
  const shown = squeezed(boxText(box));
  return (
    shown.includes(message.squeezed) ||
    (box.kind === "text" && box.isPartial && message.squeezed.endsWith(shown))
  );
}

/** The box holds a message that was entered: the program moved it back, unsent. */
function returnIfInBox(state: QueueState, message: QueuedMessage, box: TurnBox): void {
  if (message.isWatched && message.status === "entered" && holdsMessage(box, message)) {
    emitWatch(state, message, "returned", { id: message.id, receipt: "returned" });
  }
}

/**
 * A returned message ends handled at the desk once the box reads empty, or plainly holds something else. A box
 * scrolled past part of its text decides nothing: the words may be in the rows it hides.
 */
function settleReturned(state: QueueState, message: QueuedMessage, seen: TurnBox): void {
  if (message.status !== "returned" || seen.kind === "unknown") {
    return;
  }
  if (seen.kind === "empty") {
    endAtDesk(state, message);
    return;
  }
  if (!(seen.isPartial || squeezed(seen.text).includes(message.squeezed))) {
    endAtDesk(state, message);
  }
}

/**
 * Once the dialog that opened on Enter has closed, what the screen shows says what became of the message: back in
 * the box (`returned`), a turn running (`entered`), or gone (`handled-at-desk`). While the dialog is open nothing is
 * decided.
 */
function judgeAfterEnter(
  state: QueueState,
  message: QueuedMessage,
  seen: Extract<TurnLook, { kind: "seen" }>,
): void {
  if (message.status !== "afterEnter" || seen.activity === "waiting") {
    return;
  }
  if (seen.box.kind === "text" && holdsMessage(seen.box, message)) {
    emitWatch(state, message, "returned", { id: message.id, receipt: "returned" });
    return;
  }
  if (seen.activity === "working") {
    const previous = {
      status: message.status,
      hold: message.hold,
      isWatched: message.isWatched,
      watchFrom: message.watchFrom,
    };
    message.status = "entered";
    message.hold = undefined;
    message.isWatched = true;
    message.watchFrom = state.clock.now();
    if (!emit(state, message, { id: message.id, receipt: "entered" })) {
      Object.assign(message, previous);
      state.hasWatchFailure = true;
    }
    return;
  }
  endAtDesk(state, message);
}

/**
 * Ends a watched message's watch as `unconfirmed` once the bound has passed and no look later than the enter saw
 * the box clear again: the words were seen enter the box, so the submission is known, and only the run is
 * unconfirmed. The box may never have shown empty again because the program folds, keeps the words, or opens a
 * screen of its own, so the message may still have run. Written once; it is the last a follower reads.
 */
function unconfirmPastBound(state: QueueState, message: QueuedMessage, now: number): void {
  if (
    !message.isWatched ||
    message.status !== "entered" ||
    message.boxClearedAt !== undefined ||
    now - message.watchFrom < WATCH_CONFIRMED_BOUND_MS
  ) {
    return;
  }
  emitWatch(state, message, "final", {
    id: message.id,
    receipt: "unconfirmed",
    reason: "box-never-cleared",
    detail: "the words were seen enter the box, and no look afterwards saw the box clear",
  });
}

/**
 * Marks, once, for every message still watched, the first look later than its enter that saw the box clear again.
 * A look in the same instant as the enter decides nothing: the program has not moved yet.
 */
function markClearedBoxes(state: QueueState, box: TurnBox, now: number): void {
  if (box.kind !== "empty") {
    return;
  }
  for (const message of state.messages) {
    if (message.isWatched && message.watchFrom < now && message.boxClearedAt === undefined) {
      message.boxClearedAt = now;
      keepOrLog(state, message);
    }
  }
}

/**
 * Ends the watch of every message still watched: the seat was seen idle with an empty box on a look taken later
 * than its enter, so its words are not coming back.
 */
function settleWatched(state: QueueState, seen: Extract<TurnLook, { kind: "seen" }>, now: number): void {
  if (seen.box.kind !== "empty" || seen.activity !== "idle") {
    return;
  }
  for (const message of state.messages) {
    if (message.isWatched && message.watchFrom < now) {
      settleWatch(state, message);
    }
  }
}

/**
 * One look at the seat's box for the messages the program took: any of them whose whole text is in the box came
 * back, and the seat seen idle with an empty box ends the watch for the rest. Nothing is typed. Only a seat with a
 * message to watch is looked at, so no other seat pays for it.
 */
async function watchBox(state: QueueState): Promise<void> {
  state.hasWatchFailure = false;
  if (!(isQueueActive(state) && isWatching(state))) {
    return;
  }
  const seen = await state.entry.look(state.seat);
  if (!isQueueActive(state) || seen.kind !== "seen") {
    return;
  }
  const now = state.clock.now();
  for (const message of state.messages) {
    const wasBlocking = message.status === "afterEnter";
    judgeAfterEnter(state, message, seen);
    if (wasBlocking && message.status !== "afterEnter") {
      state.isDirty = true;
    }
  }
  if (seen.box.kind !== "unknown") {
    for (const message of state.messages) {
      returnIfInBox(state, message, seen.box);
      settleReturned(state, message, seen.box);
    }
  }
  markClearedBoxes(state, seen.box, now);
  settleWatched(state, seen, now);
  for (const message of state.messages) {
    unconfirmPastBound(state, message, now);
  }
}

function watchDelay(age: number): number {
  if (age < RETRY_MS) {
    return RETRY_MS - age;
  }
  if (age < WATCH_CONFIRMED_BOUND_MS) {
    return WATCH_CONFIRMED_BOUND_MS - age;
  }
  return RETRY_MS;
}

export { isWatching, watchBox, watchDelay };
