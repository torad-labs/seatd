import { describe, expect, test } from "bun:test";
import { transitionDraftSubmit } from "./draft-submit.machine.ts";
import type {
  DraftSubmitEffect,
  DraftSubmitInput,
  DraftSubmitMachineOutcome,
  DraftSubmitState,
} from "./draft-submit.types.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";
import type { SubmitLimits } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

/*
 * The draft-submit machine's transition table, row by row (06-state-machines.md). It looks at the frame once, presses
 * Enter only on a frame that showed the box drawn, holding text, with no dialog, and then only watches: no row after
 * that Enter sends a key.
 */

const WAIT_MS = 2000;
const POLL_MS = 5;
const ENTER = "\r";
const DRAFT = "a draft someone left";

const limits: SubmitLimits = { maxAttempts: 3, waitMs: WAIT_MS, pollMs: POLL_MS };

interface Row {
  readonly name: string;
  readonly from: DraftSubmitState;
  readonly event: DraftSubmitInput;
  readonly to: DraftSubmitState;
  readonly effects: readonly DraftSubmitEffect[];
}

const idle: DraftSubmitState = { kind: "idle" };
const looking: DraftSubmitState = { kind: "looking", limits };
const entering: DraftSubmitState = { kind: "entering", limits };
const awaitingCleared: DraftSubmitState = { kind: "awaitingCleared" };

function observed(inputLine: string, view: EntryView = "clear"): DraftSubmitInput {
  return { kind: "observed", inputLine, view };
}

function deadline(inputLine: string, view: EntryView = "clear"): DraftSubmitInput {
  return { kind: "deadline", inputLine, view };
}

function ended(kind: DraftSubmitMachineOutcome["kind"], enterPresses: number): Pick<Row, "to" | "effects"> {
  const outcome: DraftSubmitMachineOutcome = { kind, enterPresses };
  return { to: { kind: "ended", outcome }, effects: [{ kind: "finish", outcome }] };
}

function rejectedIn(state: DraftSubmitState, event: DraftSubmitInput): Pick<Row, "to" | "effects"> {
  return { to: state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

const pressEnter: Pick<Row, "to" | "effects"> = {
  to: entering,
  effects: [{ kind: "sendKeys", keys: ENTER }],
};

const lookingRows: readonly Row[] = [
  {
    name: "a request looks at the frame once, at once, before any key",
    from: idle,
    event: { kind: "requested", limits },
    to: looking,
    effects: [{ kind: "awaitInput", timeoutMs: 0, pollMs: POLL_MS }],
  },
  {
    name: "nothing but a request starts it",
    from: idle,
    event: { kind: "bytesSent" },
    ...rejectedIn(idle, { kind: "bytesSent" }),
  },
  {
    name: "a drawn box holding text, with no dialog, gets one Enter",
    from: looking,
    event: deadline(DRAFT),
    ...pressEnter,
  },
  {
    name: "a look that came before the deadline reads the same way",
    from: looking,
    event: observed(DRAFT),
    ...pressEnter,
  },
  {
    name: "an empty box is noDraft, and nothing is sent",
    from: looking,
    event: deadline(""),
    ...ended("noDraft", 0),
  },
  {
    name: "a dialog with focus is dialog, and nothing is sent, even with text in the box behind it",
    from: looking,
    event: deadline(DRAFT, "dialog"),
    ...ended("dialog", 0),
  },
  {
    name: "no box drawn is inputHidden, and nothing is sent",
    from: looking,
    event: deadline(INPUT_UNAVAILABLE, "boxHidden"),
    ...ended("inputHidden", 0),
  },
  {
    name: "a drawn box whose text cannot be read is inputHidden, and nothing is sent",
    from: looking,
    event: deadline(INPUT_UNAVAILABLE),
    ...ended("inputHidden", 0),
  },
  {
    name: "the seat gone before the look ends it with no Enter",
    from: looking,
    event: { kind: "seatGone" },
    ...ended("seatGone", 0),
  },
  {
    name: "a keyboard answer before any key is refused",
    from: looking,
    event: { kind: "bytesSent" },
    ...rejectedIn(looking, { kind: "bytesSent" }),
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
    ...ended("seatGone", 0),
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
    ...ended("submitted", 1),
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
    ...ended("notCleared", 1),
  },
  {
    name: "the box empty at the deadline is submitted",
    from: awaitingCleared,
    event: deadline(""),
    ...ended("submitted", 1),
  },
  {
    name: "the box still holding text at the deadline is notCleared",
    from: awaitingCleared,
    event: deadline(DRAFT),
    ...ended("notCleared", 1),
  },
  {
    name: "no box drawn at the deadline is notCleared",
    from: awaitingCleared,
    event: deadline(INPUT_UNAVAILABLE, "boxHidden"),
    ...ended("notCleared", 1),
  },
  {
    name: "the seat gone after Enter ends seatGone, with the Enter counted",
    from: awaitingCleared,
    event: { kind: "seatGone" },
    ...ended("seatGone", 1),
  },
  {
    name: "a keyboard answer while watching is refused",
    from: awaitingCleared,
    event: { kind: "bytesSent" },
    ...rejectedIn(awaitingCleared, { kind: "bytesSent" }),
  },
  {
    name: "an ended submit takes nothing more",
    from: { kind: "ended", outcome: { kind: "submitted", enterPresses: 1 } },
    event: observed(DRAFT),
    ...rejectedIn({ kind: "ended", outcome: { kind: "submitted", enterPresses: 1 } }, observed(DRAFT)),
  },
];

describe("the draft-submit machine's table (06-state-machines.md)", () => {
  for (const row of [...lookingRows, ...afterEnterRows]) {
    test(`${row.name}`, () => {
      expect(transitionDraftSubmit(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }
});

describe("Enter is never pressed twice", () => {
  const everyEvent: readonly DraftSubmitInput[] = [
    { kind: "requested", limits },
    { kind: "bytesSent" },
    { kind: "seatGone" },
    ...(["clear", "dialog", "boxHidden"] as const).flatMap((view) =>
      ["", DRAFT, INPUT_UNAVAILABLE].flatMap((line) => [observed(line, view), deadline(line, view)]),
    ),
  ];
  const afterEnter: readonly DraftSubmitState[] = [
    entering,
    awaitingCleared,
    { kind: "ended", outcome: { kind: "submitted", enterPresses: 1 } },
    { kind: "ended", outcome: { kind: "notCleared", enterPresses: 1 } },
  ];

  test("no event in any state after the Enter sends a key", () => {
    for (const state of afterEnter) {
      for (const event of everyEvent) {
        const sent = transitionDraftSubmit(state, event).effects.filter(
          (effect) => effect.kind === "sendKeys",
        );
        expect({ state: state.kind, event, sent }).toEqual({ state: state.kind, event, sent: [] });
      }
    }
  });

  test("the only key the machine ever sends is one Enter, from the one look", () => {
    for (const event of everyEvent) {
      const sent = transitionDraftSubmit(looking, event).effects.filter(
        (effect) => effect.kind === "sendKeys",
      );
      expect(sent.length).toBeLessThanOrEqual(1);
      for (const effect of sent) {
        expect(effect).toEqual({ kind: "sendKeys", keys: ENTER });
      }
    }
  });
});
