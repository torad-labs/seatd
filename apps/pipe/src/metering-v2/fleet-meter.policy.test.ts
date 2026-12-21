import { expect, test } from "bun:test";
import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { computeCumulativeDelta, validateMeterFact } from "./fleet-meter.policy.ts";

const FIRST_COST = 1.5;
const SECOND_COST = 2.25;
const LOWER_COST = 0.4;
const DELTA_SEVENTY_FIVE = 0.75;
const CONTEXT_SIZE = 48_000;

const CATALOG: AdapterCatalog = {
  adapter: "agent-v2",
  revision: "1",
  interfaces: ["conversation@1", "prompt@1", "usage@1"],
  facts: {
    usage: { type: "object" },
    turnOpened: { type: "object" },
  },
  actions: {},
  evidenceKinds: ["protocol"],
};

function usageFact(id: string, payload: Readonly<Record<string, unknown>>): AdapterFact {
  return { id, generation: 1, revision: "1", parents: [], evidence: "protocol", name: "usage", payload };
}

test("validateMeterFact accepts valid context snapshots and rejects context billed as spend", () => {
  const validContext = usageFact("c1", {
    quantity: CONTEXT_SIZE,
    unit: "tokens",
    scope: "1:turn:1",
    mode: "snapshot",
    measurement: "context",
    provenance: "seatd_context_tokens",
  });
  const bogusSpend = usageFact("c2", {
    quantity: CONTEXT_SIZE,
    unit: "USD",
    scope: "1:turn:1",
    mode: "incremental",
    measurement: "spend",
    provenance: "seatd_context_tokens",
  });
  const tokenSpend = usageFact("c3", {
    quantity: CONTEXT_SIZE,
    unit: "tokens",
    scope: "1:turn:1",
    mode: "incremental",
    measurement: "spend",
    provenance: "bad",
  });
  expect(validateMeterFact(validContext, CATALOG).ok).toBe(true);
  expect(validateMeterFact(bogusSpend, CATALOG).ok).toBe(false);
  expect(validateMeterFact(tokenSpend, CATALOG).ok).toBe(false);
  const euros = usageFact("c4", { ...tokenSpend.payload, unit: "EUR", provenance: "usage.cost" });
  expect(validateMeterFact(euros, CATALOG).ok).toBe(false);
});

test("computeCumulativeDelta guards pre-resume spend in observe-first mode and resets on decrease", () => {
  expect(computeCumulativeDelta(undefined, FIRST_COST, { baselineMode: "observe-first" })).toEqual({
    delta: 0,
    nextBaseline: FIRST_COST,
  });
  expect(computeCumulativeDelta(FIRST_COST, SECOND_COST, { baselineMode: "observe-first" })).toEqual({
    delta: DELTA_SEVENTY_FIVE,
    nextBaseline: SECOND_COST,
  });
  expect(computeCumulativeDelta(SECOND_COST, LOWER_COST, { baselineMode: "observe-first" })).toEqual({
    delta: 0,
    nextBaseline: LOWER_COST,
  });
  expect(computeCumulativeDelta(undefined, FIRST_COST, { baselineMode: "zero" })).toEqual({
    delta: FIRST_COST,
    nextBaseline: FIRST_COST,
  });
});
