import { isInputEmpty } from "./input-line.policy.ts";
import type { SubmitLimits } from "./submit.types.ts";
import type { TurnEntryInput, TurnEntryTransition } from "./turn-entry.types.ts";
import {
  awaitInput,
  endsWithPiece,
  erase,
  finish,
  readingOf,
  type StateOf,
  stay,
  unexpected,
} from "./turn-entry-steps.policy.ts";

/**
 * Enter was pressed, once. The box empty is the entry done. A dialog that opened on Enter (Claude Code's idle-return
 * question) means the message was not taken yet. At the deadline the box still showing the text means Enter did not
 * take: the text is erased, and Enter is not pressed again. The box showing anything else is no longer only the
 * text seatd entered, so nothing is erased.
 */
function awaitingCleared(state: StateOf<"awaitingCleared">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, state.presses);
  }
  const { request, presses } = state;
  if (reading.view === "dialog") {
    return finish({ kind: "dialogAfterEnter", enterPresses: presses });
  }
  if (reading.view === "clear" && isInputEmpty(reading.line)) {
    return finish({ kind: "entered", enterPresses: presses });
  }
  if (event.kind !== "deadline") {
    return stay(state);
  }
  if (reading.view === "clear" && endsWithPiece(reading.line, request, request.pieces.length - 1)) {
    return erase(
      { text: request.pieces.join(""), limits: request.limits },
      { after: { kind: "notCleared" }, presses },
    );
  }
  return finish({ kind: "boxChanged", enterPresses: presses, box: reading.line });
}

function reportErased(
  state: StateOf<"awaitingErased">,
  outcome: { readonly isErased: boolean },
): TurnEntryTransition {
  const { after, presses } = state;
  const { isErased } = outcome;
  if (after.kind === "notSeen") {
    return finish({ kind: "notSeen", enterPresses: presses, unseenPiece: after.piece, isErased });
  }
  if (after.kind === "notCleared") {
    return finish({ kind: "notCleared", enterPresses: presses, isErased });
  }
  if (isErased) {
    return finish({ kind: "erased", enterPresses: presses });
  }
  return finish({ kind: "notErased", enterPresses: presses });
}

function awaitingErased(state: StateOf<"awaitingErased">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, state.presses);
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

/** A sending state waits for the keyboard to take the bytes, then starts its wait. */
function sentThen(
  state: StateOf<"entering" | "erasing">,
  event: TurnEntryInput,
  following: StateOf<"awaitingCleared" | "awaitingErased">,
): TurnEntryTransition {
  if (event.kind !== "bytesSent") {
    return unexpected(state, event, state.presses);
  }
  return { state: following, effects: [awaitInput(limitsOf(state))] };
}

export { awaitingCleared, awaitingErased, sentThen };
