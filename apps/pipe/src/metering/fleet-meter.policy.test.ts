import { expect, test } from "bun:test";
import { computeCumulativeDelta } from "./fleet-meter.policy.ts";

const FIRST_COST = 1.5;
const SECOND_COST = 2.25;
const LOWER_COST = 0.4;
const DELTA_SEVENTY_FIVE = 0.75;
test("computeCumulativeDelta guards pre-resume spend and resets on decrease", () => {
  expect(computeCumulativeDelta(undefined, FIRST_COST)).toEqual({
    delta: 0,
    nextBaseline: FIRST_COST,
  });
  expect(computeCumulativeDelta(FIRST_COST, SECOND_COST)).toEqual({
    delta: DELTA_SEVENTY_FIVE,
    nextBaseline: SECOND_COST,
  });
  expect(computeCumulativeDelta(SECOND_COST, LOWER_COST)).toEqual({
    delta: 0,
    nextBaseline: LOWER_COST,
  });
});
