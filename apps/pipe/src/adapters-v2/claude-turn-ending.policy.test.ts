import { expect, test } from "bun:test";
import { endingOf } from "./claude-turn-ending.policy.ts";

const DONE = { subtype: "success", result: "" };
const said = (text: string): Parameters<typeof endingOf>[1] => ({
  text,
  partial: "",
  isAmbiguous: false,
  isMixed: false,
  isRobbed: false,
});

test("a turn that did not succeed says why, in the program's words if it had any", () => {
  const failure = {
    subtype: "success",
    result: "API Error: 529",
    ...Object.fromEntries([["is_error", true]]),
  };
  expect(endingOf(failure, said("so far"))).toEqual({
    status: "failed",
    reply: null,
    detail: "API Error: 529",
  });
  const isAmbiguous = true;
  expect(endingOf(DONE, { ...said(""), isAmbiguous })).toEqual({
    status: "incomplete",
    reply: null,
  });
});

test("a turn somebody stopped is interrupted, however its program says so, and any other error is a failure", () => {
  const cut = (fields: object): unknown =>
    endingOf({ subtype: "error_during_execution", ...fields }, said("")).status;
  const reason = Object.fromEntries([["terminal_reason", "aborted_tools"]]);
  expect(cut({ errors: ["interrupted"], ...reason })).toBe("interrupted");
  expect(cut({ errors: ["interrupted"] })).toBe("interrupted");
  expect(cut(reason)).toBe("interrupted");
  expect(cut({ errors: ["the model is down"] })).toBe("failed");
});

test("words that may be another answer's are no reply, and a result that says its own still is", () => {
  const mixed = { ...said("whose?"), isMixed: true };
  expect(endingOf(DONE, mixed)).toEqual({ status: "incomplete", reply: null, detail: "whose?" });
  expect(endingOf({ ...DONE, result: "mine" }, mixed)).toEqual({ status: "succeeded", reply: "mine" });
});
