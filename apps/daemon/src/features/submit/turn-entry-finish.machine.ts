import { isInputEmpty } from "./input-line.policy.ts";
import type { SubmitLimits } from "./submit.types.ts";
import type { TurnEntryInput, TurnEntryTransition } from "./turn-entry.types.ts";
import {
  awaitInput,
  endsWithPiece,
  finish,
  readingOf,
  type StateOf,
  stay,
  unexpected,
} from "./turn-entry-steps.policy.ts";

/**
 * Enter was pressed, once. The box empty is the entry done. A dialog that opened on Enter (Claude Code's idle-return
 * question) means the message was not taken yet. At the deadline the box still showing the text means clearing was
 * not observed: finish `notCleared` without sending destructive erase keystrokes (a slow program may submit right as
 * the deadline fires, and erasing then would hit an empty box and invite a duplicate retry).
 */
function awaitingCleared(state: StateOf<"awaitingCleared">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, 1);
  }
  const { request } = state;
  if (reading.view === "dialog") {
    return finish({ kind: "dialogAfterEnter", enterPresses: 1 });
  }
  if (reading.view === "clear" && isInputEmpty(reading.line)) {
    return finish({ kind: "entered", enterPresses: 1 });
  }
  if (event.kind !== "deadline") {
    return stay(state);
  }
  if (reading.view === "clear" && endsWithPiece(reading.line, request, request.pieces.length - 1)) {
    return finish({ kind: "notCleared", enterPresses: 1, isErased: false });
  }
  // A box no longer drawn has no text to report: its reading is the unavailable sentinel, never a box's words.
  if (reading.view !== "clear") {
    return finish({ kind: "boxChanged", enterPresses: 1 });
  }
  return finish({ kind: "boxChanged", enterPresses: 1, box: reading.line });
}

function reportErased(
  state: StateOf<"awaitingErased">,
  outcome: { readonly isErased: boolean },
): TurnEntryTransition {
  const { after } = state;
  const { isErased } = outcome;
  if (after.kind === "notSeen") {
    return finish({ kind: "notSeen", enterPresses: 0, unseenPiece: after.piece, isErased });
  }
  if (isErased) {
    return finish({ kind: "erased", enterPresses: 0 });
  }
  return finish({ kind: "notErased", enterPresses: 0 });
}

function awaitingErased(state: StateOf<"awaitingErased">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, 0);
  }
  if (isInputEmpty(reading.line)) {
    return reportErased(state, { isErased: true });
  }
  if (event.kind !== "deadline") {
    return stay(state);
  }
  return reportErased(state, { isErased: false });
}

function limitsOf(state: StateOf<"entering" | "erasing">): SubmitLimits {
  if (state.kind === "entering") {
    return state.request.limits;
  }
  return state.limits;
}

/** Enter goes once, with the `entering` state; an erase presses none. */
function pressesOf(state: StateOf<"entering" | "erasing">): 0 | 1 {
  if (state.kind === "entering") {
    return 1;
  }
  return 0;
}

/** A sending state waits for the keyboard to take the bytes, then starts its wait. */
function sentThen(
  state: StateOf<"entering" | "erasing">,
  event: TurnEntryInput,
  following: StateOf<"awaitingCleared" | "awaitingErased">,
): TurnEntryTransition {
  if (event.kind !== "bytesSent") {
    return unexpected(state, event, pressesOf(state));
  }
  return { state: following, effects: [awaitInput(limitsOf(state))] };
}

export { awaitingCleared, awaitingErased, sentThen };
