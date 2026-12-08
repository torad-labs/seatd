import { describe, expect, test } from "bun:test";
import {
  awaitingCleared,
  DRAFT,
  deadline,
  ENTER,
  entering,
  idle,
  idOf,
  limits,
  lookOnly,
  noKey,
  OTHER,
  observed,
  POLL_MS,
  pressed,
  pressing,
  type Row,
  WAIT_MS,
} from "./_draft-submit-machine-rows.ts";
import { transitionDraftSubmit } from "./draft-submit.machine.ts";
import type { DraftSubmitInput, DraftSubmitMachineOutcome, DraftSubmitState } from "./draft-submit.types.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";

/*
 * The draft-submit machine's transition table, row by row (06-state-machines.md). A look alone never presses a key.
 * A press looks at the frame once and presses Enter only when that frame showed the box drawn, holding the very text
 * the caller saw (the same id), with no dialog; after that it only watches. The sweep that no row presses Enter twice
 * is in draft-submit-enter.machine.test.ts.
 */

function ended(outcome: DraftSubmitMachineOutcome): Pick<Row, "to" | "effects"> {
  return { to: { kind: "ended", outcome }, effects: [{ kind: "finish", outcome }] };
}

function rejectedIn(state: DraftSubmitState, event: DraftSubmitInput): Pick<Row, "to" | "effects"> {
  return { to: state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

const pressEnter: Pick<Row, "to" | "effects"> = {
  to: entering,
  effects: [{ kind: "sendKeys", keys: ENTER }],
};

const startRows: readonly Row[] = [
  {
    name: "a look looks at the frame once, at once",
    from: idle,
    event: { kind: "requested", limits, expected: undefined },
    to: lookOnly,
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: POLL_MS }],
  },
  {
    name: "a press looks at the frame once, at once, before any key, holding the id it was given",
    from: idle,
    event: { kind: "requested", limits, expected: idOf(DRAFT) },
    to: pressing,
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: POLL_MS }],
  },
  {
    name: "nothing but a request starts it",
    from: idle,
    event: { kind: "bytesSent" },
    ...rejectedIn(idle, { kind: "bytesSent" }),
  },
];

const lookOnlyRows: readonly Row[] = [
  {
    name: "a look at a drawn box holding text, with no dialog, reports the text and its id, and presses nothing",
    from: lookOnly,
    event: deadline(DRAFT),
    ...ended({
      kind: "draft",
      enterPresses: 0,
      draft: { id: idOf(DRAFT), text: DRAFT, isScrolledPastStart: false },
    }),
  },
  {
    name: "a look at an empty box is noDraft",
    from: lookOnly,
    event: deadline(""),
    ...ended(noKey("noDraft")),
  },
  {
    name: "a look at a dialog is dialog, even with text in the box behind it",
    from: lookOnly,
    event: deadline(DRAFT, "dialog"),
    ...ended(noKey("dialog")),
  },
  {
    name: "a look with no box drawn is inputHidden",
    from: lookOnly,
    event: deadline(INPUT_UNAVAILABLE, "boxHidden"),
    ...ended(noKey("inputHidden")),
  },
];

const pressingRows: readonly Row[] = [
  {
    name: "the box holding the text whose id was given gets one Enter",
    from: pressing,
    event: deadline(DRAFT),
    ...pressEnter,
  },
  {
    name: "a look that came before the deadline reads the same way",
    from: pressing,
    event: observed(DRAFT),
    ...pressEnter,
  },
  {
    name: "the box holding other text is draftChanged with the text it holds now, and nothing is sent",
    from: pressing,
    event: deadline(OTHER),
    ...ended({
      kind: "draftChanged",
      enterPresses: 0,
      draft: { id: idOf(OTHER), text: OTHER, isScrolledPastStart: false },
    }),
  },
  {
    name: "an empty box is noDraft, and nothing is sent",
    from: pressing,
    event: deadline(""),
    ...ended(noKey("noDraft")),
  },
  {
    name: "a dialog with focus is dialog, and nothing is sent, even with the very draft behind it",
    from: pressing,
    event: deadline(DRAFT, "dialog"),
    ...ended(noKey("dialog")),
  },
  {
    name: "no box drawn is inputHidden, and nothing is sent",
    from: pressing,
    event: deadline(INPUT_UNAVAILABLE, "boxHidden"),
    ...ended(noKey("inputHidden")),
  },
  {
    name: "a drawn box whose text cannot be read is inputHidden, and nothing is sent",
    from: pressing,
    event: deadline(INPUT_UNAVAILABLE),
    ...ended(noKey("inputHidden")),
  },
  {
    name: "the seat gone before the look ends it with no Enter",
    from: pressing,
    event: { kind: "seatGone" },
    ...ended(noKey("seatGone")),
  },
  {
    name: "a keyboard answer before any key is refused",
    from: pressing,
    event: { kind: "bytesSent" },
    ...rejectedIn(pressing, { kind: "bytesSent" }),
  },
];

const afterEnterRows: readonly Row[] = [
  {
    name: "the keyboard took Enter: watch the box for the closed loop's wait",
    from: entering,
    event: { kind: "bytesSent" },
    to: awaitingCleared,
    effects: [{ kind: "awaitInput", timeoutMs: WAIT_MS, pollMs: POLL_MS }],
  },
  {
    name: "the keyboard found no seat: Enter never reached it",
    from: entering,
    event: { kind: "seatGone" },
    ...ended(noKey("seatGone")),
  },
  {
    name: "a look while Enter is still going is refused",
    from: entering,
    event: observed(DRAFT),
    ...rejectedIn(entering, observed(DRAFT)),
  },
  {
    name: "the box empty after Enter is submitted",
    from: awaitingCleared,
    event: observed(""),
    ...ended(pressed("submitted")),
  },
  {
    name: "the box still holding the text waits on, sending nothing",
    from: awaitingCleared,
    event: observed(DRAFT),
    to: awaitingCleared,
    effects: [],
  },
  {
    name: "the box not drawn for a moment waits on, sending nothing",
    from: awaitingCleared,
    event: observed(INPUT_UNAVAILABLE, "boxHidden"),
    to: awaitingCleared,
    effects: [],
  },
  {
    name: "a dialog that opened after Enter ends notCleared at once: a second Enter would answer it",
    from: awaitingCleared,
    event: observed(DRAFT, "dialog"),
    ...ended(pressed("notCleared")),
  },
  {
    name: "the box empty at the deadline is submitted",
    from: awaitingCleared,
    event: deadline(""),
    ...ended(pressed("submitted")),
  },
  {
    name: "the box still holding text at the deadline is notCleared",
    from: awaitingCleared,
    event: deadline(DRAFT),
    ...ended(pressed("notCleared")),
  },
  {
    name: "no box drawn at the deadline is notCleared",
    from: awaitingCleared,
    event: deadline(INPUT_UNAVAILABLE, "boxHidden"),
    ...ended(pressed("notCleared")),
  },
  {
    name: "the seat gone after Enter is seatEnded, with the Enter counted, as a draft like /exit ends its program",
    from: awaitingCleared,
    event: { kind: "seatGone" },
    ...ended(pressed("seatEnded")),
  },
  {
    name: "a keyboard answer while watching is refused",
    from: awaitingCleared,
    event: { kind: "bytesSent" },
    ...rejectedIn(awaitingCleared, { kind: "bytesSent" }),
  },
  {
    name: "an ended submit takes nothing more",
    from: { kind: "ended", outcome: pressed("submitted") },
    event: observed(DRAFT),
    ...rejectedIn({ kind: "ended", outcome: pressed("submitted") }, observed(DRAFT)),
  },
];

describe("the draft-submit machine's table (06-state-machines.md)", () => {
  for (const row of [...startRows, ...lookOnlyRows, ...pressingRows, ...afterEnterRows]) {
    test(`${row.name}`, () => {
      expect(transitionDraftSubmit(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});
