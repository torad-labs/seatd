import { describe, expect, test } from "bun:test";
import { transitionSubmit } from "./submit.machine.ts";
import type {
  SubmitEffect,
  SubmitInput,
  SubmitLimits,
  SubmitOutcome,
  SubmitRequest,
  SubmitState,
} from "./submit.types.ts";

const MAX_ATTEMPTS = 3;
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const PASTE_KEYS = `${PASTE_START}hello${PASTE_END}`;
const COLLAPSED_PASTE = /^paste receipt \d+$/u;

const limits: SubmitLimits = { maxAttempts: MAX_ATTEMPTS, waitMs: 2000, pollMs: 5 };
const request: SubmitRequest = { text: "hello", limits };
const markerRequest: SubmitRequest = { ...request, text: `a${PASTE_END}b` };

const idle: SubmitState = { kind: "idle" };
const clearing: SubmitState = { kind: "clearing", request };
const awaitingEmpty: SubmitState = { kind: "awaitingEmpty", request };
const pasting: SubmitState = { kind: "pasting", request };
const awaitingEcho: SubmitState = { kind: "awaitingEcho", request };
const entering = (attempt: number): SubmitState => ({ kind: "entering", request, attempt });
const awaitingCleared = (attempt: number): SubmitState => ({ kind: "awaitingCleared", request, attempt });
const failed = (kind: Exclude<SubmitOutcome["kind"], "submitted">, attempts: number): SubmitState => ({
  kind: "failed",
  outcome: { kind, attempts },
});
const submitted = (attempts: number): SubmitState => ({
  kind: "submitted",
  outcome: { kind: "submitted", attempts },
});

const observed = (inputLine: string): SubmitInput => ({ kind: "observed", inputLine });
const deadline = (inputLine: string): SubmitInput => ({ kind: "deadline", inputLine });
const bytesSent: SubmitInput = { kind: "bytesSent" };
const seatGone: SubmitInput = { kind: "seatGone" };

describe("profile-defined paste acknowledgments", () => {
  const configured = { ...request, echoPattern: COLLAPSED_PASTE };

  test("a summary can acknowledge a paste only after the input was cleared and text sent", () => {
    const beforePaste: SubmitState = { kind: "awaitingEmpty", request: configured };
    expect(transitionSubmit(beforePaste, observed("paste receipt 1")).effects).toEqual([]);
    const afterPaste: SubmitState = { kind: "awaitingEcho", request: configured };
    expect(transitionSubmit(afterPaste, observed("paste receipt 1")).effects).toEqual([pressEnter]);
  });

  test("an unconfigured or unrelated summary never causes Enter", () => {
    expect(transitionSubmit(awaitingEcho, observed("paste receipt 1")).effects).toEqual([]);
    const afterPaste: SubmitState = { kind: "awaitingEcho", request: configured };
    expect(transitionSubmit(afterPaste, observed("unrelated output")).effects).toEqual([]);
  });
});

function finishOf(state: SubmitState): SubmitEffect[] {
  if (state.kind === "submitted" || state.kind === "failed") {
    return [{ kind: "finish", outcome: state.outcome }];
  }
  return [];
}
const awaitEmpty: SubmitEffect = { kind: "awaitInput", until: "empty", timeoutMs: 2000, pollMs: 5 };
const awaitEcho: SubmitEffect = { kind: "awaitInput", until: "echo", timeoutMs: 2000, pollMs: 5 };
const pressEnter: SubmitEffect = { kind: "sendKeys", keys: "\r" };

interface Row {
  readonly name: string;
  readonly from: SubmitState;
  readonly event: SubmitInput;
  readonly to: SubmitState;
  readonly effects: readonly SubmitEffect[];
}

const rows: readonly Row[] = [
  {
    name: "a request without the paste end marker starts by sending Ctrl-A, Ctrl-K",
    from: idle,
    event: { kind: "submitRequested", request },
    to: clearing,
    effects: [{ kind: "sendKeys", keys: "\u0001\u000b" }],
  },
  {
    name: "a request containing ESC[201~ fails with nothing written",
    from: idle,
    event: { kind: "submitRequested", request: markerRequest },
    to: failed("pasteMarkerInText", 0),
    effects: finishOf(failed("pasteMarkerInText", 0)),
  },
  {
    name: "once the clear keys are sent, it waits for an empty input line",
    from: clearing,
    event: bytesSent,
    to: awaitingEmpty,
    effects: [awaitEmpty],
  },
  {
    name: "an empty input line starts the bracketed paste",
    from: awaitingEmpty,
    event: observed(""),
    to: pasting,
    effects: [{ kind: "sendKeys", keys: PASTE_KEYS }],
  },
  {
    name: "leftover input keeps it waiting for empty",
    from: awaitingEmpty,
    event: observed("> stale"),
    to: awaitingEmpty,
    effects: [],
  },
  {
    name: "a deadline with leftover input fails clearNotObserved, attempts 0",
    from: awaitingEmpty,
    event: deadline("> stale"),
    to: failed("clearNotObserved", 0),
    effects: finishOf(failed("clearNotObserved", 0)),
  },
  {
    name: "a deadline whose last reading is empty still pastes, as the legacy's last look does",
    from: awaitingEmpty,
    event: deadline(""),
    to: pasting,
    effects: [{ kind: "sendKeys", keys: PASTE_KEYS }],
  },
  {
    name: "once the paste is sent, it waits for the echo",
    from: pasting,
    event: bytesSent,
    to: awaitingEcho,
    effects: [awaitEcho],
  },
  {
    name: "the echoed text presses Enter, attempt 1",
    from: awaitingEcho,
    event: observed("> hello"),
    to: entering(1),
    effects: [pressEnter],
  },
  {
    name: "a partial echo keeps it waiting",
    from: awaitingEcho,
    event: observed("> hel"),
    to: awaitingEcho,
    effects: [],
  },
  {
    name: "a deadline without the echo fails pasteNotEchoed, attempts 0, and sends no Enter",
    from: awaitingEcho,
    event: deadline("> hel"),
    to: failed("pasteNotEchoed", 0),
    effects: finishOf(failed("pasteNotEchoed", 0)),
  },
  {
    name: "a deadline whose last reading shows the echo presses Enter",
    from: awaitingEcho,
    event: deadline("> hello"),
    to: entering(1),
    effects: [pressEnter],
  },
  {
    name: "once Enter is sent, it waits for the input line to clear",
    from: entering(1),
    event: bytesSent,
    to: awaitingCleared(1),
    effects: [awaitEmpty],
  },
  {
    name: "a cleared input line after the first Enter is submitted, attempts 1",
    from: awaitingCleared(1),
    event: observed(""),
    to: submitted(1),
    effects: finishOf(submitted(1)),
  },
  {
    name: "a cleared input line after the second Enter is submitted, attempts 2",
    from: awaitingCleared(2),
    event: observed(""),
    to: submitted(2),
    effects: finishOf(submitted(2)),
  },
  {
    name: "text still on the input line keeps it waiting",
    from: awaitingCleared(1),
    event: observed("> hello"),
    to: awaitingCleared(1),
    effects: [],
  },
  {
    name: "a deadline at attempt 1 presses Enter again as attempt 2",
    from: awaitingCleared(1),
    event: deadline("> hello"),
    to: entering(2),
    effects: [pressEnter],
  },
  {
    name: "a deadline at attempt 2 presses Enter again as attempt 3",
    from: awaitingCleared(2),
    event: deadline("> hello"),
    to: entering(MAX_ATTEMPTS),
    effects: [pressEnter],
  },
  {
    name: "a deadline at attempt 3 fails inputNeverCleared, attempts 3",
    from: awaitingCleared(MAX_ATTEMPTS),
    event: deadline("> hello"),
    to: failed("inputNeverCleared", MAX_ATTEMPTS),
    effects: finishOf(failed("inputNeverCleared", MAX_ATTEMPTS)),
  },
  {
    name: "a deadline at attempt 3 whose last reading is empty is submitted",
    from: awaitingCleared(MAX_ATTEMPTS),
    event: deadline(""),
    to: submitted(MAX_ATTEMPTS),
    effects: finishOf(submitted(MAX_ATTEMPTS)),
  },
  {
    name: "the seat going away while waiting for empty fails seatGone",
    from: awaitingEmpty,
    event: seatGone,
    to: failed("seatGone", 0),
    effects: finishOf(failed("seatGone", 0)),
  },
  {
    name: "the seat going away while waiting for the echo fails seatGone",
    from: awaitingEcho,
    event: seatGone,
    to: failed("seatGone", 0),
    effects: finishOf(failed("seatGone", 0)),
  },
  {
    name: "the seat going away while waiting to clear keeps the attempt count",
    from: awaitingCleared(2),
    event: seatGone,
    to: failed("seatGone", 2),
    effects: finishOf(failed("seatGone", 2)),
  },
  {
    name: "the seat going away while the clear keys are sent fails seatGone",
    from: clearing,
    event: seatGone,
    to: failed("seatGone", 0),
    effects: finishOf(failed("seatGone", 0)),
  },
  {
    name: "the seat going away while the paste is sent fails seatGone",
    from: pasting,
    event: seatGone,
    to: failed("seatGone", 0),
    effects: finishOf(failed("seatGone", 0)),
  },
  {
    name: "the seat going away while Enter is sent keeps the attempt count",
    from: entering(1),
    event: seatGone,
    to: failed("seatGone", 1),
    effects: finishOf(failed("seatGone", 1)),
  },
];

const rejections: readonly { readonly from: SubmitState; readonly event: SubmitInput }[] = [
  { from: idle, event: bytesSent },
  { from: idle, event: observed("") },
  { from: clearing, event: observed("") },
  { from: pasting, event: deadline("") },
  { from: entering(1), event: observed("") },
  { from: awaitingEmpty, event: bytesSent },
  { from: awaitingEcho, event: { kind: "submitRequested", request } },
  { from: awaitingCleared(1), event: bytesSent },
  { from: submitted(1), event: { kind: "submitRequested", request } },
  { from: submitted(1), event: seatGone },
  { from: failed("clearNotObserved", 0), event: observed("") },
];

describe("closed-loop submit machine", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionSubmit(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }

  for (const row of rejections) {
    test(`${row.event.kind} in ${row.from.kind} is rejected and changes nothing`, () => {
      expect(transitionSubmit(row.from, row.event)).toEqual({
        state: row.from,
        effects: [{ kind: "rejected", event: row.event.kind, state: row.from.kind }],
      });
    });
  }
});
