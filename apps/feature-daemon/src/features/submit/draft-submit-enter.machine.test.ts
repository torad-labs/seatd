import { describe, expect, test } from "bun:test";
import {
  awaitingCleared,
  DRAFT,
  deadline,
  ENTER,
  entering,
  idOf,
  limits,
  lookOnly,
  OTHER,
  observed,
  pressed,
  pressing,
} from "./_draft-submit-machine-rows.ts";
import { transitionDraftSubmit } from "./draft-submit.machine.ts";
import type { DraftSubmitEffect, DraftSubmitInput, DraftSubmitState } from "./draft-submit.types.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";

/*
 * The draft submit's one promise about keys, swept over every state and every event its tests can write: a look sends
 * none, a press sends one Enter at most and only on a clear frame holding the text whose id it was given, and nothing
 * after that Enter sends another.
 */

describe("Enter is never pressed twice, and never by a look", () => {
  const everyEvent: readonly DraftSubmitInput[] = [
    { kind: "requested", limits, expected: undefined },
    { kind: "requested", limits, expected: idOf(DRAFT) },
    { kind: "bytesSent" },
    { kind: "seatGone" },
    ...(["clear", "dialog", "boxHidden"] as const).flatMap((view) =>
      ["", DRAFT, OTHER, INPUT_UNAVAILABLE].flatMap((line) => [observed(line, view), deadline(line, view)]),
    ),
  ];
  const keysSent = (state: DraftSubmitState, event: DraftSubmitInput): readonly DraftSubmitEffect[] =>
    transitionDraftSubmit(state, event).effects.filter((effect) => effect.kind === "sendKeys");
  const afterEnter: readonly DraftSubmitState[] = [
    entering,
    awaitingCleared,
    { kind: "ended", outcome: pressed("submitted") },
    { kind: "ended", outcome: pressed("notCleared") },
  ];

  test("no event in any state after the Enter sends a key", () => {
    for (const state of afterEnter) {
      for (const event of everyEvent) {
        expect({ state: state.kind, event, sent: keysSent(state, event) }).toEqual({
          state: state.kind,
          event,
          sent: [],
        });
      }
    }
  });

  test("a look sends no key, whatever the frame shows", () => {
    for (const event of everyEvent) {
      expect({ event, sent: keysSent(lookOnly, event) }).toEqual({ event, sent: [] });
    }
  });

  test("a press sends one Enter at most, and only on a clear frame holding the text whose id it was given", () => {
    for (const event of everyEvent) {
      const sent = keysSent(pressing, event);
      const isTheDraft =
        (event.kind === "observed" || event.kind === "deadline") &&
        event.view === "clear" &&
        event.inputLine === DRAFT;
      const expected: DraftSubmitEffect[] = [];
      if (isTheDraft) {
        expected.push({ kind: "sendKeys", keys: ENTER });
      }
      expect({ event, sent }).toEqual({ event, sent: expected });
    }
  });
});
