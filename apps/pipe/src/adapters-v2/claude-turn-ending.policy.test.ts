import { expect, test } from "bun:test";
import { endingOf } from "./claude-turn-ending.policy.ts";

const NOTICE = "\n⚠ Individual quota reached. Resets in 114h.\n";
const DONE = { subtype: "success", result: "" };
const said = (text: string): Parameters<typeof endingOf>[1] => ({ text, partial: "", isAmbiguous: false });

test("what agy says when it cannot go on is no reply", () => {
  expect(endingOf(DONE, said(NOTICE), "agy")).toEqual({
    status: "failed",
    reply: null,
    detail: NOTICE.trim(),
  });
  // From anybody else, or as part of an answer, it is what was said.
  expect(endingOf(DONE, said(NOTICE), "codex")).toEqual({ status: "succeeded", reply: NOTICE });
  expect(endingOf(DONE, said(`It says:${NOTICE}`), "agy")).toMatchObject({ status: "succeeded" });
});

test("a turn that did not succeed says why, in the program's words if it had any", () => {
  const failure = {
    subtype: "success",
    result: "API Error: 529",
    ...Object.fromEntries([["is_error", true]]),
  };
  expect(endingOf(failure, said("so far"), "claude-stream")).toEqual({
    status: "failed",
    reply: null,
    detail: "API Error: 529",
  });
  const isAmbiguous = true;
  expect(endingOf(DONE, { ...said(""), isAmbiguous }, "claude-stream")).toEqual({
    status: "incomplete",
    reply: null,
  });
});

test("a turn somebody stopped is interrupted, however its program says so, and any other error is a failure", () => {
  const cut = (fields: object): unknown =>
    endingOf({ subtype: "error_during_execution", ...fields }, said(""), "agy").status;
  const reason = Object.fromEntries([["terminal_reason", "aborted_tools"]]);
  expect(cut({ errors: ["interrupted"], ...reason })).toBe("interrupted");
  expect(cut({ errors: ["interrupted"] })).toBe("interrupted");
  expect(cut(reason)).toBe("interrupted");
  expect(cut({ errors: ["the model is down"] })).toBe("failed");
});
