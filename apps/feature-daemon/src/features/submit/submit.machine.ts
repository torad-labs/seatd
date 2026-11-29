import { hasEchoed, hasPasteEndMarker, isInputEmpty, PASTE_END_MARKER } from "./input-line.policy.ts";
import type {
  InputLine,
  SubmitEffect,
  SubmitInput,
  SubmitOutcome,
  SubmitRequest,
  SubmitState,
  SubmitTransition,
} from "./submit.types.ts";

/** Ctrl-A then Ctrl-K, which wipe leftover input (`submit/ClosedLoop.kt:26-32`). */
const CLEAR_KEYS = "\u0001\u000b";
const PASTE_START_MARKER = "\u001b[200~";
const ENTER = "\r";

function start(request: SubmitRequest): SubmitTransition {
  if (hasPasteEndMarker(request.text)) {
    return finish({ kind: "pasteMarkerInText", attempts: 0 });
  }
  return {
    state: { kind: "clearing", request },
    effects: [{ kind: "sendKeys", keys: CLEAR_KEYS }],
  };
}

type WaitingState = Extract<SubmitState, { kind: "awaitingEmpty" | "awaitingEcho" | "awaitingCleared" }>;

/** A sending state waits for the keyboard to confirm the bytes left, then starts the next wait. */
function sent(
  state: Extract<SubmitState, { kind: "clearing" | "pasting" | "entering" }>,
  event: SubmitInput,
  next: WaitingState,
  until: "empty" | "echo",
): SubmitTransition {
  if (event.kind === "seatGone") {
    return finish({ kind: "seatGone", attempts: attemptOf(state) });
  }
  if (event.kind !== "bytesSent") {
    return rejected(state, event);
  }
  const { limits } = next.request;
  return {
    state: next,
    effects: [{ kind: "awaitInput", until, timeoutMs: limits.waitMs, pollMs: limits.pollMs }],
  };
}

/** An event that is not a reading of the input line: the seat going ends the submit, anything else is refused. */
function unread(state: SubmitState, event: SubmitInput, attempts: number): SubmitTransition {
  if (event.kind === "seatGone") {
    return finish({ kind: "seatGone", attempts });
  }
  return rejected(state, event);
}

/** A reading that is not what the wait is for: the deadline ends the submit with `outcome`, anything earlier waits on. */
function unmetBy(state: SubmitState, event: SubmitInput, outcome: SubmitOutcome): SubmitTransition {
  if (event.kind === "deadline") {
    return finish(outcome);
  }
  return stay(state);
}

function idle(state: Extract<SubmitState, { kind: "idle" }>, event: SubmitInput): SubmitTransition {
  if (event.kind === "submitRequested") {
    return start(event.request);
  }
  return rejected(state, event);
}

function awaitingEmpty(
  state: Extract<SubmitState, { kind: "awaitingEmpty" }>,
  event: SubmitInput,
): SubmitTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unread(state, event, 0);
  }
  if (isInputEmpty(reading)) {
    const keys = `${PASTE_START_MARKER}${state.request.text}${PASTE_END_MARKER}`;
    return { state: { kind: "pasting", request: state.request }, effects: [{ kind: "sendKeys", keys }] };
  }
  return unmetBy(state, event, { kind: "clearNotObserved", attempts: 0 });
}

function awaitingEcho(
  state: Extract<SubmitState, { kind: "awaitingEcho" }>,
  event: SubmitInput,
): SubmitTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unread(state, event, 0);
  }
  if (hasEchoed(reading, state.request)) {
    return enter(state.request, 1);
  }
  // Enter is never pressed when the paste was not seen: that is the false-receipt path.
  return unmetBy(state, event, { kind: "pasteNotEchoed", attempts: 0 });
}

function awaitingCleared(
  state: Extract<SubmitState, { kind: "awaitingCleared" }>,
  event: SubmitInput,
): SubmitTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unread(state, event, state.attempt);
  }
  if (isInputEmpty(reading)) {
    return finish({ kind: "submitted", attempts: state.attempt });
  }
  if (event.kind !== "deadline") {
    return stay(state);
  }
  if (state.attempt < state.request.limits.maxAttempts) {
    return enter(state.request, state.attempt + 1);
  }
  return finish({ kind: "inputNeverCleared", attempts: state.attempt });
}

function enter(request: SubmitRequest, attempt: number): SubmitTransition {
  return {
    state: { kind: "entering", request, attempt },
    effects: [{ kind: "sendKeys", keys: ENTER }],
  };
}

function readingOf(event: SubmitInput): InputLine | undefined {
  if (event.kind === "observed" || event.kind === "deadline") {
    return event.inputLine;
  }
  return undefined;
}

function attemptOf(state: SubmitState): number {
  if (state.kind === "entering" || state.kind === "awaitingCleared") {
    return state.attempt;
  }
  return 0;
}

function finish(outcome: SubmitOutcome): SubmitTransition {
  const effects: SubmitEffect[] = [{ kind: "finish", outcome }];
  if (outcome.kind === "submitted") {
    return { state: { kind: "submitted", outcome }, effects };
  }
  return { state: { kind: "failed", outcome }, effects };
}

function stay(state: SubmitState): SubmitTransition {
  return { state, effects: [] };
}

function rejected(state: SubmitState, event: SubmitInput): SubmitTransition {
  const effect: SubmitEffect = { kind: "rejected", event: event.kind, state: state.kind };
  return { state, effects: [effect] };
}

/**
 * The closed-loop submit machine (06-state-machines.md section 3, `submit/ClosedLoop.kt`): clear the
 * input and see it empty, paste and see it echoed, press Enter and see it cleared, pressing again up to
 * the attempt limit.
 */
export function transitionSubmit(state: SubmitState, event: SubmitInput): SubmitTransition {
  switch (state.kind) {
    case "idle":
      return idle(state, event);
    case "clearing":
      return sent(state, event, { kind: "awaitingEmpty", request: state.request }, "empty");
    case "pasting":
      return sent(state, event, { kind: "awaitingEcho", request: state.request }, "echo");
    case "entering":
      return sent(
        state,
        event,
        { kind: "awaitingCleared", request: state.request, attempt: state.attempt },
        "empty",
      );
    case "awaitingEmpty":
      return awaitingEmpty(state, event);
    case "awaitingEcho":
      return awaitingEcho(state, event);
    case "awaitingCleared":
      return awaitingCleared(state, event);
    case "submitted":
    case "failed":
      return rejected(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable submit state ${JSON.stringify(unreachable)}`);
    }
  }
}
