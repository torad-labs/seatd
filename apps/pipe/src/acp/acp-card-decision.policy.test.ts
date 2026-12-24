import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { cardOutcomeOf, permissionInputKey, refusalWordsOf } from "./acp-card-decision.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/* What Desktop's answer to one approval card decides, read once, for the exact call the card showed. */

const SHOWN = { cwd: "/elsewhere", tags: ["a", "b"], nested: { x: 1, y: 2 } };
const CALL = { inputKey: permissionInputKey(SHOWN), toolUseId: "tool-1" };

function allow(body: JsonRecord): JsonRecord {
  return { subtype: "success", response: { behavior: "allow", ...body } };
}

test("only approval for the exact tool and input survives, regardless of key order", () => {
  const echoed = wireObject([
    ["updatedInput", { nested: { y: 2, x: 1 }, tags: ["a", "b"], cwd: "/elsewhere" }],
    ["toolUseID", "tool-1"],
  ]);
  for (const [label, body, mismatch] of [
    ["implicit", {}, undefined],
    ["reordered keys", echoed, undefined],
    ["another tool", wireObject([["toolUseID", "tool-2"]]), "call"],
    ["changed value", { updatedInput: { ...SHOWN, cwd: "/" } }, "input"],
    ["array order", { updatedInput: { ...SHOWN, tags: ["b", "a"] } }, "input"],
    ["added key", { updatedInput: { ...SHOWN, host: "box" } }, "input"],
    ["null", { updatedInput: null }, "input"],
  ] as const) {
    let expected: ReturnType<typeof cardOutcomeOf> = { kind: "approved" };
    if (mismatch !== undefined) {
      expected = { kind: "mismatched", what: mismatch };
    }
    expect(cardOutcomeOf(allow(body), CALL), label).toEqual(expected);
  }
});

test("a denial, a failed delivery and a malformed reply stay distinct, whatever a denial's label or reason says", () => {
  for (const [reply, expected] of [
    [
      { subtype: "success", response: { behavior: "deny", message: "No" } },
      { kind: "denied", reason: "No" },
    ],
    [
      { subtype: "success", response: { behavior: "deny", refusalKind: "approved", updatedInput: SHOWN } },
      { kind: "denied", reason: undefined },
    ],
    [
      { subtype: "success", response: { behavior: "deny", message: "" } },
      { kind: "denied", reason: undefined },
    ],
    [
      { subtype: "error", error: "unreachable" },
      { kind: "unavailable", reason: "unreachable" },
    ],
    [{ subtype: "error" }, { kind: "unavailable", reason: undefined }],
    [{ subtype: "success", response: { behavior: "ask" } }, { kind: "invalid" }],
    [{ subtype: "success" }, { kind: "invalid" }],
  ] as const) {
    expect(cardOutcomeOf(reply, CALL), JSON.stringify(reply)).toStrictEqual(expected);
  }
});

test("each refusal distinguishes a location approval from a change in Desktop's words", () => {
  for (const [outcome, place, change] of [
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
    [
      { kind: "unavailable", reason: "x" },
      "Desktop session approval failed: x",
      "Desktop approval failed: x",
    ],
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
  ] as const) {
    expect(refusalWordsOf(outcome, "place"), JSON.stringify(outcome)).toBe(place);
    expect(refusalWordsOf(outcome, "change"), JSON.stringify(outcome)).toBe(change);
  }
});
