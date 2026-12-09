import { describe, expect, test } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-result-rows.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { SUBMIT_DRAFT_CAPABILITY, SUBMIT_DRAFT_VERB } from "./verb-submit-draft.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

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
  test("is in the table, addresses its seat and is offered behind submit-draft in the hello", () => {
    const spec = verbSpecOf("submitDraft");
    expect(spec.targetArgument).toBe("seat");
    expect(spec.capability).toBe(SUBMIT_DRAFT_CAPABILITY);
    expect(VERB_CAPABILITIES).toContain(SUBMIT_DRAFT_CAPABILITY);
  });

  test("takes a seat alone, to look, or a seat and the draft's id, to press", () => {
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent" })).toEqual(
      accepts({ seat: "agent", draft: undefined }),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent", draft: ID })).toEqual(
      accepts({ seat: "agent", draft: ID }),
    );
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({})).toEqual(refusal("missing seat"));
  });

  test("refuses a draft that is not an id seatd gave, such as the text itself, so it is never pressed on a guess", () => {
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

describe("a reply to submitDraft that reports a draft", () => {
  runRows(read, [
    {
      name: "a look that found a draft reads its text and id, with no Enter",
      result: { outcome: "draft", enterPresses: 0, screenHash: "1a", draft: WIRE_SEEN },
      expected: accepts({ outcome: "draft", enterPresses: 0, screenHash: "1a", draft: SEEN }),
    },
    {
      name: "a changed draft reads the text the box holds now, with no Enter",
      result: { outcome: "draftChanged", enterPresses: 0, screenHash: "1b", draft: WIRE_SEEN },
      expected: accepts({ outcome: "draftChanged", enterPresses: 0, screenHash: "1b", draft: SEEN }),
    },
    {
      name: "a draft read from a box scrolled past its start reads so",
      result: {
        outcome: "draft",
        enterPresses: 0,
        screenHash: "1d",
        draft: { ...WIRE_SEEN, scrolledPastStart: true },
      },
      expected: accepts({
        outcome: "draft",
        enterPresses: 0,
        screenHash: "1d",
        draft: { ...SEEN, isScrolledPastStart: true },
      }),
    },
    {
      name: "a changed draft from a box scrolled past its start reads so too",
      result: {
        outcome: "draftChanged",
        enterPresses: 0,
        screenHash: "1e",
        draft: { ...WIRE_SEEN, scrolledPastStart: true },
      },
      expected: accepts({
        outcome: "draftChanged",
        enterPresses: 0,
        screenHash: "1e",
        draft: { ...SEEN, isScrolledPastStart: true },
      }),
    },
    {
      name: "an older daemon's draft without scrolledPastStart reads as not known, never as not scrolled",
      result: {
        outcome: "draft",
        enterPresses: 0,
        screenHash: "1f",
        draft: { id: ID, text: "fix the tests" },
      },
      expected: accepts({
        outcome: "draft",
        enterPresses: 0,
        screenHash: "1f",
        draft: { id: ID, text: "fix the tests", isScrolledPastStart: undefined },
      }),
    },
  ]);
});

describe("a reply to submitDraft after a press, or with nothing to report", () => {
  runRows(read, [
    {
      name: "a submitted draft reads its one Enter and the hash",
      result: { outcome: "submitted", enterPresses: 1, screenHash: "1a2b" },
      expected: accepts({ outcome: "submitted", enterPresses: 1, screenHash: "1a2b", draft: undefined }),
    },
    {
      name: "a seat that ended after the Enter reads its one Enter",
      result: { outcome: "seatEnded", enterPresses: 1, screenHash: "1c" },
      expected: accepts({ outcome: "seatEnded", enterPresses: 1, screenHash: "1c", draft: undefined }),
    },
    {
      name: "an empty box reads noDraft with no Enter",
      result: { outcome: "noDraft", enterPresses: 0, screenHash: "0" },
      expected: accepts({ outcome: "noDraft", enterPresses: 0, screenHash: "0", draft: undefined }),
    },
    {
      name: "an outcome a newer daemon added reads as unknown, not as a broken reply",
      result: { outcome: "queued", enterPresses: 1, screenHash: "9" },
      expected: accepts({ outcome: "unknown", enterPresses: 1, screenHash: "9", draft: undefined }),
    },
    {
      name: "a draft outcome without the draft cannot be read",
      result: { outcome: "draft", enterPresses: 0, screenHash: "9" },
      expected: refusal("reply has no draft"),
    },
    {
      name: "a draft without its text cannot be read",
      result: { outcome: "draftChanged", enterPresses: 0, screenHash: "9", draft: { id: ID } },
      expected: refusal("reply has no valid draft"),
    },
    {
      name: "a reply with no outcome cannot be read",
      result: { enterPresses: 0, screenHash: "9" },
      expected: refusal("reply has no valid outcome"),
    },
    {
      name: "a reply with no Enter count cannot be read",
      result: { outcome: "dialog", screenHash: "9" },
      expected: refusal("reply has no enterPresses"),
    },
    {
      name: "a reply with no hash cannot be read",
      result: { outcome: "dialog", enterPresses: 0 },
      expected: refusal("reply has no screenHash"),
    },
  ]);
});
