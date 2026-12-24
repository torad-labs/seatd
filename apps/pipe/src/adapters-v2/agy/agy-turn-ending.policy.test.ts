import { expect, test } from "bun:test";
import { endDetailOf } from "./agy-turn-ending.policy.ts";

test("a turn's end says what went wrong, or else as much as it had said", () => {
  expect(endDetailOf({ error: "the model is down", said: "so far" })).toBe("the model is down");
  expect(endDetailOf({ error: undefined, said: " so far " })).toBe("so far");
});
