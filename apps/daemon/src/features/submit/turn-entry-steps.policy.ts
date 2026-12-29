import { INPUT_UNAVAILABLE, PASTE_END_MARKER } from "./input-line.policy.ts";
import { hasEchoed } from "./paste-echo.policy.ts";
import type { InputLine, SubmitLimits } from "./submit.types.ts";
import type {
  AfterErase,
  EntryView,
  TurnEnterRequest,
  TurnEntryEffect,
  TurnEntryInput,
  TurnEntryMachineOutcome,
  TurnEntryState,
  TurnEntryTransition,
} from "./turn-entry.types.ts";
import { squeezed } from "./turn-pieces.policy.ts";

const PASTE_START_MARKER = "\u001b[200~";
const ENTER = "\r";
/** DEL, what Backspace sends: it erases one character before the cursor, and nothing in an empty box. */
const DELETE = "\u007f";
const VISIBLE = /\S/u;

type StateOf<Kind extends TurnEntryState["kind"]> = Extract<TurnEntryState, { kind: Kind }>;

/** What a reading showed: the box's text, and what the frame shows around it. */
interface Reading {
  readonly line: InputLine;
  readonly view: EntryView;
}

function readingOf(event: TurnEntryInput): Reading | undefined {
  if (event.kind === "observed" || event.kind === "deadline") {
    return { line: event.inputLine, view: event.view };
  }
  return undefined;
}

function finish(outcome: TurnEntryMachineOutcome): TurnEntryTransition {
  const effects: TurnEntryEffect[] = [{ kind: "finish", outcome }];
  if (outcome.kind === "entered" || outcome.kind === "erased") {
    return { state: { kind: "entered", outcome }, effects };
  }
  return { state: { kind: "failed", outcome }, effects };
}

function stay(state: TurnEntryState): TurnEntryTransition {
  return { state, effects: [] };
}

function rejected(state: TurnEntryState, event: TurnEntryInput): TurnEntryTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

/** An event no step waits for: the seat going ends the entry, anything else is refused. */
function unexpected(state: TurnEntryState, event: TurnEntryInput, presses: number): TurnEntryTransition {
  if (event.kind === "seatGone") {
    return finish({ kind: "seatGone", enterPresses: presses });
  }
  return rejected(state, event);
}

function awaitInput(limits: SubmitLimits): Extract<TurnEntryEffect, { kind: "awaitInput" }> {
  return { kind: "awaitInput", timeoutMs: limits.waitMs, pollMs: limits.pollMs };
}

/** What the box shows of piece `piece`: the program does not show a mode prefix, so the first piece loses it. */
function shownOf(request: TurnEnterRequest, piece: number): string {
  const text = request.pieces[piece] ?? "";
  if (piece === 0 && request.hiddenPrefix !== "" && text.startsWith(request.hiddenPrefix)) {
    return text.slice(request.hiddenPrefix.length);
  }
  return text;
}

/**
 * The box's visible text ends with the piece: all of the box's text, or its last rows when it scrolled. A text that
 * was not cut may also show by its own last rows alone, or as the program's marker.
 */
function endsWithPiece(line: InputLine, request: TurnEnterRequest, piece: number): boolean {
  if (line === INPUT_UNAVAILABLE) {
    return false;
  }
  if (request.uncut !== undefined) {
    return hasEchoed(line, { text: shownOf(request, piece), echoPattern: request.uncut.echoPattern });
  }
  return squeezed(line).endsWith(squeezed(shownOf(request, piece)));
}

/** Nothing more is typed: a dialog has focus or the box is not drawn, so a key would land elsewhere. */
function pause(view: Exclude<EntryView, "clear">, typedPieces: number): TurnEntryTransition {
  return finish({ kind: "paused", enterPresses: 0, pause: view, typedPieces });
}

/** One DEL per UTF-16 unit of `text`, which erases it from the box and does nothing in an empty one. */
function erase(
  to: { readonly text: string; readonly limits: SubmitLimits },
  context: { readonly after: AfterErase; readonly presses: number },
): TurnEntryTransition {
  return {
    state: { kind: "erasing", limits: to.limits, after: context.after, presses: context.presses },
    effects: [{ kind: "sendKeys", keys: DELETE.repeat(to.text.length) }],
  };
}

function typed(request: TurnEnterRequest, through: number): string {
  return request.pieces.slice(0, through).join("");
}

function pasteOf(request: TurnEnterRequest, piece: number): string {
  return `${PASTE_START_MARKER}${request.pieces[piece] ?? ""}${PASTE_END_MARKER}`;
}

function paste(
  request: TurnEnterRequest,
  to: { readonly piece: number; readonly before: string },
): TurnEntryTransition {
  return {
    state: { kind: "pasting", request, piece: to.piece, before: to.before },
    effects: [{ kind: "sendKeys", keys: pasteOf(request, to.piece) }],
  };
}

/**
 * Enter, pressed once and never again: a second one could land in a dialog that opened after the first. The caller
 * is told just before it goes, so it can store that Enter may have been pressed.
 */
function pressEnter(request: TurnEnterRequest): TurnEntryTransition {
  return {
    state: { kind: "entering", request, presses: 1 },
    effects: [{ kind: "enterStarts" }, { kind: "sendKeys", keys: ENTER }],
  };
}

/**
 * The next step once a look shows the frame clear: the next piece goes, or Enter after the last. Every key is
 * sent on a look taken just before it, so nothing is typed into a dialog that opened since.
 */
function next(
  request: TurnEnterRequest,
  to: { readonly piece: number; readonly reading: Reading },
): TurnEntryTransition {
  const { piece, reading } = to;
  if (reading.view !== "clear") {
    return pause(reading.view, piece);
  }
  if (piece >= request.pieces.length) {
    return pressEnter(request);
  }
  return paste(request, { piece, before: reading.line });
}

/** The attempt's first key is about to go: the caller is told before it, on a fresh attempt and a resumed one alike. */
function firstKey(step: TurnEntryTransition): TurnEntryTransition {
  return { state: step.state, effects: [{ kind: "typingStarts" }, ...step.effects] };
}

export {
  awaitInput,
  endsWithPiece,
  erase,
  finish,
  firstKey,
  next,
  pause,
  type Reading,
  readingOf,
  rejected,
  type StateOf,
  shownOf,
  stay,
  typed,
  unexpected,
  VISIBLE,
};
