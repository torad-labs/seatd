import { expect, test } from "bun:test";
import { drawnCallOf, toldCallOf } from "./acp-interaction-calls.policy.ts";

test("a call's id is told once in a session, whatever agy names its calls, and leads back to the call", () => {
  const drawn = ["c", "c_g1", "c_g2", "c_g2_g2", "c_r2", "_g1"];
  const calls = [1, 2].flatMap((generation) => drawn.map((call) => ({ call, generation })));
  const told = calls.map(({ call, generation }) => toldCallOf(generation, call));
  expect(new Set(told).size).toBe(calls.length);
  expect(told.map(drawnCallOf)).toEqual(calls.map(({ call }) => call));
  expect(toldCallOf(1, "c")).toBe("c");
});
