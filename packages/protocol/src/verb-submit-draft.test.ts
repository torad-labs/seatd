import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { SUBMIT_DRAFT_VERB } from "./verb-submit-draft.ts";

/*
 * `submitDraft` names one seat, as `submit` does, behind a capability of its own: a client asks the hello before it
 * sends the verb, so an older daemon is never sent a verb it cannot read. Without `draft` it only looks and reports
 * the box's text with its id; with `draft` it presses Enter only on text whose id is that one. Its reply says how it
 * ended, how many times Enter was pressed and the frame's hash; an outcome a newer daemon adds reads as unknown.
 */

const read: (result: JsonValue) => unknown = SUBMIT_DRAFT_VERB.readResult;
/** A well-formed id: 16 lowercase hex digits. */
const ID_DIGITS = 16;
const ID = "a".repeat(ID_DIGITS);
/** A draft as the wire carries it, from a box not scrolled past the draft's start. */
const WIRE_SEEN: JsonObject = { id: ID, text: "fix the tests", scrolledPastStart: false };
/** The same draft as the client reads it. */
const SEEN: { readonly id: string; readonly text: string; readonly isScrolledPastStart: boolean } = {
  id: ID,
  text: "fix the tests",
  isScrolledPastStart: false,
};

describe("the submitDraft verb", () => {
  test("submission needs the exact draft id produced by a look", () => {
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent" })).toEqual(
      accepts({ seat: "agent", draft: undefined }),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent", draft: ID })).toEqual(
      accepts({ seat: "agent", draft: ID }),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({})).toEqual(refusal("missing seat"));
    const reason = "draft must be the 16 lowercase hex digits a look returned as draft.id";
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent", draft: "fix the tests" })).toEqual(
      refusal(reason),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent", draft: ID.toUpperCase() })).toEqual(
      refusal(reason),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent", draft: 7 })).toEqual(refusal(reason));
  });
});

test("a draft reply distinguishes a look from an attempted or refused press", () => {
  for (const outcome of ["draft", "draftChanged"]) {
    const report = { outcome, enterPresses: 0, screenHash: "1a" };
    for (const scrolled of [true, false, undefined]) {
      let draft: JsonObject = { id: ID, text: SEEN.text };
      if (scrolled !== undefined) {
        draft = { ...WIRE_SEEN, scrolledPastStart: scrolled };
      }
      expect(read({ ...report, draft }), outcome).toEqual(
        accepts({ ...report, draft: { ...SEEN, isScrolledPastStart: scrolled } }),
      );
    }
    expect(read(report)).toEqual(refusal("reply has no draft"));
    expect(read({ ...report, draft: { id: ID } })).toEqual(refusal("reply has no valid draft"));
  }
  for (const [outcome, enterPresses, expected] of [
    ["submitted", 1, "submitted"],
    ["seatEnded", 1, "seatEnded"],
    ["noDraft", 0, "noDraft"],
    ["queued", 1, "unknown"],
  ] as const) {
    const reply = { outcome, enterPresses, screenHash: "1a" };
    expect(read(reply)).toEqual(accepts({ ...reply, outcome: expected, draft: undefined }));
  }
  expect(
    requiredFieldViolations(
      SUBMIT_DRAFT_VERB.readResult,
      { outcome: "dialog", enterPresses: 0, screenHash: "1a" },
      { enumerated: ["outcome"] },
    ),
  ).toEqual([]);
});
