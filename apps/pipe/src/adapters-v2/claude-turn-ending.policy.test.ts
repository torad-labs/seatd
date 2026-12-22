import { expect, test } from "bun:test";
import { endingOf } from "./claude-turn-ending.policy.ts";

const DONE = { subtype: "success", result: "" };
const said = (text: string): Parameters<typeof endingOf>[1] => ({ text, partial: "", isAmbiguous: false });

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
