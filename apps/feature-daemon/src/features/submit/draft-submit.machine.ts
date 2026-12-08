import type {
  DraftSubmitInput,
  DraftSubmitMachineOutcome,
  DraftSubmitState,
  DraftSubmitTransition,
} from "./draft-submit.types.ts";
import { INPUT_UNAVAILABLE, isInputEmpty } from "./input-line.policy.ts";
import type { InputLine } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

const ENTER = "\r";

type StateOf<Kind extends DraftSubmitState["kind"]> = Extract<DraftSubmitState, { kind: Kind }>;

interface Reading {
  readonly line: InputLine;
  readonly view: EntryView;
  readonly draftId: string;
  readonly isScrolledPastStart: boolean;
}

function readingOf(event: DraftSubmitInput): Reading | undefined {
  if (event.kind === "observed" || event.kind === "deadline") {
    return {
      line: event.inputLine,
      view: event.view,
      draftId: event.draftId,
      isScrolledPastStart: event.isScrolledPastStart,
    };
  }
  return undefined;
}

function finish(outcome: DraftSubmitMachineOutcome): DraftSubmitTransition {
  return { state: { kind: "ended", outcome }, effects: [{ kind: "finish", outcome }] };
}

function rejected(state: DraftSubmitState, event: DraftSubmitInput): DraftSubmitTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

/**
 * An event no step waits for: the seat going ends the submit, anything else is refused. Gone before Enter reached it,
 * the seat is gone; gone after, it ended on that Enter, which is counted (a draft like `/exit` ends its program).
 */
function unexpected(
  state: DraftSubmitState,
  event: DraftSubmitInput,
  options: { readonly isEnterPressed: boolean },
): DraftSubmitTransition {
  if (event.kind !== "seatGone") {
    return rejected(state, event);
  }
  if (options.isEnterPressed) {
    return finish({ kind: "seatEnded", enterPresses: 1 });
  }
  return finish({ kind: "seatGone", enterPresses: 0 });
}

/** A box the frame draws and whose text seatd read: a box drawn but read as unavailable holds nothing known. */
function isBoxRead(reading: Reading): boolean {
  return reading.view === "clear" && reading.line !== INPUT_UNAVAILABLE;
}

function start(state: StateOf<"idle">, event: DraftSubmitInput): DraftSubmitTransition {
  if (event.kind !== "requested") {
    return rejected(state, event);
  }
  return {
    state: { kind: "looking", limits: event.limits, expected: event.expected },
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: event.limits.pollMs }],
  };
}

/**
 * The one look. A look reports the box's text and id and presses nothing. A press sends Enter only when the frame
 * showed the box drawn, holding the text whose id it was given, with no dialog; other text is reported as it is now.
 * Either draft says whether the box was scrolled past its start. A press on the rows of a scrolled box is allowed: the caller chose it knowing.
 */
function looking(state: StateOf<"looking">, event: DraftSubmitInput): DraftSubmitTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, { isEnterPressed: false });
  }
  if (reading.view === "dialog") {
    return finish({ kind: "dialog", enterPresses: 0 });
  }
  if (!isBoxRead(reading)) {
    return finish({ kind: "inputHidden", enterPresses: 0 });
  }
  if (isInputEmpty(reading.line)) {
    return finish({ kind: "noDraft", enterPresses: 0 });
  }
  const draft = { id: reading.draftId, text: reading.line, isScrolledPastStart: reading.isScrolledPastStart };
  if (state.expected === undefined) {
    return finish({ kind: "draft", enterPresses: 0, draft });
  }
  if (state.expected !== draft.id) {
    return finish({ kind: "draftChanged", enterPresses: 0, draft });
  }
  return { state: { kind: "entering", limits: state.limits }, effects: [{ kind: "sendKeys", keys: ENTER }] };
}

function entering(state: StateOf<"entering">, event: DraftSubmitInput): DraftSubmitTransition {
  if (event.kind !== "bytesSent") {
    return unexpected(state, event, { isEnterPressed: false });
  }
  return {
    state: { kind: "awaitingCleared" },
    effects: [{ kind: "awaitInput", timeoutMs: state.limits.waitMs, pollMs: state.limits.pollMs }],
  };
}

/**
 * Enter was pressed, once. The box read empty is the draft submitted. A dialog that took focus ends the wait at once:
 * nothing more is sent, and a second Enter would answer it. At the deadline anything but an empty box is notCleared.
 */
function awaitingCleared(state: StateOf<"awaitingCleared">, event: DraftSubmitInput): DraftSubmitTransition {
  const reading = readingOf(event);
  if (reading === undefined) {
    return unexpected(state, event, { isEnterPressed: true });
  }
  if (isBoxRead(reading) && isInputEmpty(reading.line)) {
    return finish({ kind: "submitted", enterPresses: 1 });
  }
  if (reading.view === "dialog" || event.kind === "deadline") {
    return finish({ kind: "notCleared", enterPresses: 1 });
  }
  return { state, effects: [] };
}

/**
 * The draft-submit machine (06-state-machines.md). It submits text already in a seat's input box, which seatd did not
 * type, in two calls: a look reports the box's text and its id and presses nothing; a press given that id looks at the
 * frame once and presses Enter only when that frame showed the box drawn, holding that same text, with no dialog, then
 * watches the box for the closed loop's wait. It presses Enter at most once and sends no other key, so it never types,
 * edits or clears text, and a dialog that opens after its Enter is never answered by a second one.
 */
export function transitionDraftSubmit(
  state: DraftSubmitState,
  event: DraftSubmitInput,
): DraftSubmitTransition {
  switch (state.kind) {
    case "idle":
      return start(state, event);
    case "looking":
      return looking(state, event);
    case "entering":
      return entering(state, event);
    case "awaitingCleared":
      return awaitingCleared(state, event);
    case "ended":
      return rejected(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable draft-submit state ${JSON.stringify(unreachable)}`);
    }
  }
}
