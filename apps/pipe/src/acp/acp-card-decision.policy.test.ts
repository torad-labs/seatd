import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  type CardOutcome,
  cardOutcomeOf,
  permissionInputKey,
  refusalWordsOf,
} from "./acp-card-decision.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/* What Desktop's answer to one approval card decides, read once, for the exact call the card showed. */

const SHOWN = { cwd: "/elsewhere", tags: ["a", "b"], nested: { x: 1, y: 2 } };
const CALL = { inputKey: permissionInputKey(SHOWN), toolUseId: "tool-1" };

function allow(body: JsonRecord): JsonRecord {
  return { subtype: "success", response: { behavior: "allow", ...body } };
}

test.each<[string, JsonRecord, CardOutcome]>([
  ["an allow naming nothing more", allow({}), { kind: "approved" }],
  [
    "an allow echoing the call with keys in another order",
    allow(
      wireObject([
        ["updatedInput", { nested: { y: 2, x: 1 }, tags: ["a", "b"], cwd: "/elsewhere" }],
        ["toolUseID", "tool-1"],
      ]),
    ),
    { kind: "approved" },
  ],
  [
    "an allow of another call",
    allow(wireObject([["toolUseID", "tool-2"]])),
    { kind: "mismatched", what: "call" },
  ],
  [
    "an allow of a changed value",
    allow({ updatedInput: { ...SHOWN, cwd: "/" } }),
    { kind: "mismatched", what: "input" },
  ],
  [
    "an allow with reordered array items",
    allow({ updatedInput: { ...SHOWN, tags: ["b", "a"] } }),
    { kind: "mismatched", what: "input" },
  ],
  [
    "an allow with a field added",
    allow({ updatedInput: { ...SHOWN, host: "box" } }),
    { kind: "mismatched", what: "input" },
  ],
  [
    "an allow whose input is not an object",
    allow({ updatedInput: null }),
    { kind: "mismatched", what: "input" },
  ],
  [
    "a deny with Desktop's reason",
    { subtype: "success", response: { behavior: "deny", message: "No" } },
    { kind: "denied", reason: "No" },
  ],
  [
    "a denial cannot approve even if a refusal label claims otherwise",
    { subtype: "success", response: { behavior: "deny", refusalKind: "approved", updatedInput: SHOWN } },
    { kind: "denied", reason: undefined },
  ],
  [
    "a deny without one",
    { subtype: "success", response: { behavior: "deny", message: "" } },
    { kind: "denied", reason: undefined },
  ],
  [
    "a failed card",
    { subtype: "error", error: "unreachable" },
    { kind: "unavailable", reason: "unreachable" },
  ],
  ["a failed card without a reason", { subtype: "error" }, { kind: "unavailable", reason: undefined }],
  [
    "an answer neither allow nor deny",
    { subtype: "success", response: { behavior: "ask" } },
    { kind: "invalid" },
  ],
  ["an answer with no body", { subtype: "success" }, { kind: "invalid" }],
])("%s", (_name, response, outcome) => {
  expect(cardOutcomeOf(response, CALL)).toEqual(outcome);
});

test.each<[Exclude<CardOutcome, { kind: "approved" }>, string, string]>([
  [
    { kind: "denied", reason: "No" },
    "Desktop declined the session location: No",
    "Desktop declined the change: No",
  ],
  [
    { kind: "denied", reason: undefined },
    "Desktop declined the session location.",
    "Desktop declined the change.",
  ],
  [{ kind: "unavailable", reason: "x" }, "Desktop session approval failed: x", "Desktop approval failed: x"],
  [
    { kind: "invalid" },
    "Desktop returned an invalid session approval.",
    "Desktop returned an invalid approval.",
  ],
  [
    { kind: "mismatched", what: "call" },
    "Desktop answered a different tool call.",
    "Desktop answered a different tool call.",
  ],
  [
    { kind: "mismatched", what: "input" },
    "Desktop approved different session arguments.",
    "Desktop approved different arguments.",
  ],
  [{ kind: "expired" }, "Desktop session approval timed out.", "Desktop change approval timed out."],
  [
    { kind: "cancelled", by: "typed-over" },
    "Session approval cancelled by a new chat message.",
    "Session approval cancelled by a new chat message.",
  ],
])("a refused card says so in its own words: %o", (outcome, place, change) => {
  expect(refusalWordsOf(outcome, "place")).toBe(place);
  expect(refusalWordsOf(outcome, "change")).toBe(change);
});
