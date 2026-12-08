import { describe, expect, test } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-result-rows.ts";
import type { JsonValue } from "./json-value.types.ts";
import { SUBMIT_DRAFT_CAPABILITY, SUBMIT_DRAFT_VERB } from "./verb-submit-draft.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

/*
 * `submitDraft` names one seat, as `submit` does, behind a capability of its own: a client asks the hello before it
 * sends the verb, so an older daemon is never sent a verb it cannot read. Its reply says how the draft submit ended,
 * how many times Enter was pressed and the frame's hash; an outcome a newer daemon adds reads as unknown.
 */

const read: (result: JsonValue) => unknown = SUBMIT_DRAFT_VERB.readResult;

describe("the submitDraft verb", () => {
  test("is in the table, addresses its seat and is offered behind submit-draft in the hello", () => {
    const spec = verbSpecOf("submitDraft");
    expect(spec.targetArgument).toBe("seat");
    expect(spec.capability).toBe(SUBMIT_DRAFT_CAPABILITY);
    expect(VERB_CAPABILITIES).toContain(SUBMIT_DRAFT_CAPABILITY);
  });

  test("takes the seat and nothing else", () => {
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({ seat: "agent" })).toEqual(accepts({ seat: "agent" }));
    expect<unknown>(SUBMIT_DRAFT_VERB.parseArguments({})).toEqual(refusal("missing seat"));
  });
});

describe("a reply to submitDraft", () => {
  runRows(read, [
    {
      name: "a submitted draft reads its one Enter and the hash",
      result: { outcome: "submitted", enterPresses: 1, screenHash: "1a2b" },
      expected: accepts({ outcome: "submitted", enterPresses: 1, screenHash: "1a2b" }),
    },
    {
      name: "an empty box reads noDraft with no Enter",
      result: { outcome: "noDraft", enterPresses: 0, screenHash: "0" },
      expected: accepts({ outcome: "noDraft", enterPresses: 0, screenHash: "0" }),
    },
    {
      name: "an outcome a newer daemon added reads as unknown, not as a broken reply",
      result: { outcome: "queued", enterPresses: 1, screenHash: "9" },
      expected: accepts({ outcome: "unknown", enterPresses: 1, screenHash: "9" }),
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
