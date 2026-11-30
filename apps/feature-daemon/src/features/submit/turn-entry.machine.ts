import { hasPasteEndMarker, isInputEmpty } from "./input-line.policy.ts";
import type {
  TurnEnterRequest,
  TurnEntryInput,
  TurnEntryState,
  TurnEntryTransition,
} from "./turn-entry.types.ts";
import { awaitingCleared, awaitingErased, sentThen } from "./turn-entry-finish.machine.ts";
import {
  awaitInput,
  endsWithPiece,
  erase,
  finish,
  firstKey,
  next,
  pause,
  readingOf,
  rejected,
  type StateOf,
  shownOf,
  stay,
  typed,
  unexpected,
  VISIBLE,
} from "./turn-entry-steps.policy.ts";

function startEnter(request: TurnEnterRequest): TurnEntryTransition {
  if (request.pieces.length === 0) {
    return finish({ kind: "emptyText", enterPresses: 0 });
  }
  if (hasPasteEndMarker(request.pieces.join(""))) {
    return finish({ kind: "pasteMarkerInText", enterPresses: 0 });
  }
  return {
    state: { kind: "readingBox", request },
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: request.limits.pollMs }],
  };
}

function start(state: TurnEntryState, event: TurnEntryInput): TurnEntryTransition {
  if (event.kind !== "requested") {
    return rejected(state, event);
  }
  const { request } = event;
  if (request.kind === "erase") {
    return erase(request, { after: { kind: "none" }, presses: 0 });
  }
  return startEnter(request);
}

/**
 * The first look: an empty box takes the first piece, a box that still holds the typed pieces resumes, any other is
 * a draft. Either way that goes, the attempt's first key is announced before it (`typingStarts`).
 */
function readingBox(state: StateOf<"readingBox">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, 0);
  }
  const { request } = state;
  const { resumeAt } = request;
  if (reading.view !== "clear") {
    return pause(reading.view, resumeAt);
  }
  if (isInputEmpty(reading.line)) {
    return firstKey(next(request, { piece: 0, reading }));
  }
  if (resumeAt > 0 && endsWithPiece(reading.line, request, resumeAt - 1)) {
    return firstKey(next(request, { piece: resumeAt, reading }));
  }
  return finish({ kind: "boxNotEmpty", enterPresses: 0, box: reading.line });
}

function pasting(state: StateOf<"pasting">, event: TurnEntryInput): TurnEntryTransition {
  if (event.kind !== "bytesSent") {
    return unexpected(state, event, 0);
  }
  const { request, piece, before } = state;
  if (VISIBLE.test(shownOf(request, piece))) {
    return {
      state: { kind: "awaitingEcho", request, piece, before },
      effects: [awaitInput(request.limits)],
    };
  }
  return { state: { kind: "settling", request, piece }, effects: [{ kind: "settle", ms: request.settleMs }] };
}

/** A piece nothing can show was pasted and the settle wait is over: look again before the next key. */
function settling(state: StateOf<"settling">, event: TurnEntryInput): TurnEntryTransition {
  if (event.kind !== "settled") {
    return unexpected(state, event, 0);
  }
  const { request, piece } = state;
  return {
    state: { kind: "checking", request, next: piece + 1 },
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: request.limits.pollMs }],
  };
}

function checking(state: StateOf<"checking">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, 0);
  }
  return next(state.request, { piece: state.next, reading });
}

/**
 * The piece is seen when the box's visible text ends with it, and has changed if it ended with it before the
 * piece went (a piece that repeats the box's end). Seen, the next key goes on this same look, when it shows the
 * frame clear. A piece not seen by the deadline is erased, unless a dialog has focus: no key is sent into one.
 */
function awaitingEcho(state: StateOf<"awaitingEcho">, event: TurnEntryInput): TurnEntryTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, 0);
  }
  const { request, piece, before } = state;
  const isSeen = endsWithPiece(reading.line, request, piece) && (reading.line !== before || piece === 0);
  if (isSeen) {
    return next(request, { piece: piece + 1, reading });
  }
  if (reading.view !== "clear") {
    return pause(reading.view, piece + 1);
  }
  if (event.kind !== "deadline") {
    return stay(state);
  }
  return erase(
    { text: typed(request, piece + 1), limits: request.limits },
    { after: { kind: "notSeen", piece: piece + 1 }, presses: 0 },
  );
}

/**
 * The turn-entry machine (06-state-machines.md section 3a). An enter request looks at the frame and goes only
 * when the box is drawn with no dialog and is empty; pastes each piece and sees it in the box before the next
 * goes, or waits `settleMs` after a piece that is only whitespace; looks again just before every key; presses
 * Enter once, after the last piece, and sees the box clear. A piece never seen is erased with one DEL per code unit
 * typed. After the one Enter nothing is erased: a box that keeps the text ends `notCleared`, since a program slow to
 * take it may empty the box as the keys land, and one that shows something else, or is no longer drawn, ends
 * `boxChanged`; a dialog that takes focus stops the typing with nothing sent into it. An erase request alone empties a
 * box holding text seatd entered. It never sends Ctrl-A, Ctrl-K or Esc, so a draft is never touched and a
 * running turn never interrupted. Two effects announce what is about to reach the seat, so the caller can store a
 * mark first (35-durable-turn-inbox.md section 4): `typingStarts` before the first key of every attempt, a resumed
 * one too, and `enterStarts` before the one Enter.
 */
export function transitionTurnEntry(state: TurnEntryState, event: TurnEntryInput): TurnEntryTransition {
  switch (state.kind) {
    case "idle":
      return start(state, event);
    case "readingBox":
      return readingBox(state, event);
    case "pasting":
      return pasting(state, event);
    case "settling":
      return settling(state, event);
    case "checking":
      return checking(state, event);
    case "awaitingEcho":
      return awaitingEcho(state, event);
    case "entering":
      return sentThen(state, event, {
        kind: "awaitingCleared",
        request: state.request,
        presses: state.presses,
      });
    case "awaitingCleared":
      return awaitingCleared(state, event);
    case "erasing":
      return sentThen(state, event, {
        kind: "awaitingErased",
        limits: state.limits,
        after: state.after,
        presses: state.presses,
      });
    case "awaitingErased":
      return awaitingErased(state, event);
    case "entered":
    case "failed":
      return rejected(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable turn-entry state ${JSON.stringify(unreachable)}`);
    }
  }
}
