import { expect, test } from "bun:test";
import { endingOf } from "./claude-turn-ending.policy.ts";

const said = (text: string): Parameters<typeof endingOf>[1] => ({
  text,
  partial: "",
  isAmbiguous: false,
  isMixed: false,
  isRobbed: false,
});

test("terminal failure takes precedence over partial text; only interruption evidence marks a stop", () => {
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
  const cut = (fields: object): unknown =>
    endingOf({ subtype: "error_during_execution", ...fields }, said("")).status;
  const reason = Object.fromEntries([["terminal_reason", "aborted_tools"]]);
  expect(cut({ errors: ["interrupted"], ...reason })).toBe("interrupted");
  expect(cut({ errors: ["interrupted"] })).toBe("interrupted");
  expect(cut(reason)).toBe("interrupted");
  expect(cut({ errors: ["the model is down"] })).toBe("failed");
});
