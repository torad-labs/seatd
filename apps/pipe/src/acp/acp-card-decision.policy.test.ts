import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  cardOutcomeOf,
  declinedResultOf,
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
    expect(cardOutcomeOf(allow(body), CALL, "other"), label).toEqual(expected);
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
    expect(cardOutcomeOf(reply, CALL, "other"), JSON.stringify(reply)).toStrictEqual(expected);
  }
});

test("Desktop may put its own arguments in a call to a tool it serves, and nothing that is no arguments", () => {
  const consented = { ...SHOWN, _consent: "granted" };
  expect(cardOutcomeOf(allow({ updatedInput: consented }), CALL, "desktop")).toEqual({
    kind: "approved",
    input: consented,
  });
  expect(cardOutcomeOf(allow({ updatedInput: SHOWN }), CALL, "desktop")).toEqual({ kind: "approved" });
  expect(cardOutcomeOf(allow({ updatedInput: null }), CALL, "desktop")).toEqual({
    kind: "mismatched",
    what: "input",
  });
  expect(cardOutcomeOf(allow(wireObject([["toolUseID", "tool-2"]])), CALL, "desktop")).toEqual({
    kind: "mismatched",
    what: "call",
  });
});

test("each refusal says in words what became of the approval", () => {
  for (const [outcome, words] of [
    [{ kind: "denied", reason: "No" }, "Desktop declined the call: No"],
    [{ kind: "denied", reason: undefined }, "Desktop declined the call."],
    [{ kind: "unavailable", reason: "x" }, "Desktop approval failed: x"],
    [{ kind: "invalid" }, "Desktop returned an invalid approval."],
    [{ kind: "mismatched", what: "call" }, "Desktop answered a different tool call."],
    [{ kind: "mismatched", what: "input" }, "Desktop returned arguments that cannot be read."],
    [{ kind: "cancelled", by: "typed-over" }, "Session approval cancelled by a new chat message."],
  ] as const) {
    expect(refusalWordsOf(outcome), JSON.stringify(outcome)).toBe(words);
  }
});

test("only the person's word makes a call read as declined, in Claude Code's words and with what the person said", () => {
  const declined = "The user doesn't want to proceed with this tool use. The tool use was rejected";
  const said = `${declined} (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nUse the other port.`;
  expect(declinedResultOf({ kind: "denied", reason: said })).toBe(said);
  for (const outcome of [
    { kind: "denied", reason: undefined },
    { kind: "denied", reason: "User rejected Bash." },
    { kind: "cancelled", by: "typed-over" },
  ] as const) {
    expect(declinedResultOf(outcome)?.startsWith(declined), JSON.stringify(outcome)).toBe(true);
  }
  for (const outcome of [
    { kind: "unavailable", reason: "unreachable" },
    { kind: "cancelled", by: "turn-ended" },
    { kind: "approved" },
  ] as const) {
    expect(declinedResultOf(outcome), JSON.stringify(outcome)).toBeUndefined();
  }
});
