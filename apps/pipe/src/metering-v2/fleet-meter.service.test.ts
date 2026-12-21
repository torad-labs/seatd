import { expect, test } from "bun:test";
import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { createFleetMeterConsumer } from "./fleet-meter.service.ts";

const TOKENS_BURNED = 2500;
const CONTEXT_TOKENS = 48_000;
const BOGUS_TOKENS = 1200;
const FLOAT_PRECISION = 6;
const STEP_TEN = 10;
const STEP_FIFTY = 50;
const TIME_HUNDRED = 100;
const TIME_ONE_TEN = 110;
const TIME_ONE_TWENTY = 120;
const TIME_ONE_THIRTY = 130;
const COST_BASE_A = 1.5;
const COST_NEXT_A = 2.25;
const COST_BASE_B = 0.4;
const COST_NEXT_B = 0.9;
const COST_GEN2_BASE = 10;
const COST_GEN2_NEXT = 10.25;
const EXPECTED_CUMULATIVE_USD = 1.5;

const METER_CATALOG: AdapterCatalog = {
  adapter: "agent-v2",
  revision: "1",
  interfaces: ["conversation@1", "prompt@1", "usage@1"],
  facts: {
    input: { type: "object" },
    turnOpened: { type: "object" },
    turnEnded: { type: "object" },
    promptOpened: { type: "object" },
    promptSettled: { type: "object" },
    usage: { type: "object" },
  },
  actions: { input: { type: "object", required: ["text"] } },
  evidenceKinds: ["protocol"],
};

function makeFact(
  id: string,
  name: string,
  options: {
    readonly generation?: number;
    readonly parents?: readonly string[];
    readonly payload: Readonly<Record<string, unknown>>;
  },
): AdapterFact {
  return {
    id,
    generation: options.generation ?? 1,
    revision: "1",
    parents: options.parents ?? [],
    evidence: "protocol",
    name,
    payload: options.payload,
  };
}

function spendFact(
  id: string,
  generation: number,
  options: { readonly scope: string; readonly quantity: number },
): AdapterFact {
  return makeFact(id, "usage", {
    generation,
    payload: {
      quantity: options.quantity,
      unit: "USD",
      scope: options.scope,
      mode: "cumulative",
      measurement: "spend",
      provenance: "result.total_cost_usd",
    },
  });
}

test("fleet meter binds turn ownership synchronously at turn entry across seat handover", () => {
  const meter = createFleetMeterConsumer({
    catalog: METER_CATALOG,
    initialOwner: { attemptId: "att-1", owner: "worker-a", workId: "work-1" },
  });
  const inputEntered = makeFact("f1", "input", {
    payload: { input: "in-1", status: "entered", turn: "1:turn:1" },
  });
  const turnOpened = makeFact("f2", "turnOpened", {
    parents: ["f1"],
    payload: { turn: "1:turn:1", opener: "in-1" },
  });
  const turnEnded = makeFact("f3", "turnEnded", {
    parents: ["f2"],
    payload: {
      turn: "1:turn:1",
      opener: "in-1",
      contributors: [],
      unconfirmed: [],
      status: "succeeded",
      reply: "done",
    },
  });
  const delayedUsage = makeFact("f4", "usage", {
    parents: ["f3"],
    payload: {
      quantity: TOKENS_BURNED,
      unit: "tokens",
      scope: "1:turn:1",
      mode: "incremental",
      measurement: "tokens",
      provenance: "result.usage",
    },
  });

  expect(meter.recordTurnEntry(inputEntered)).toEqual({
    attemptId: "att-1",
    owner: "worker-a",
    workId: "work-1",
  });
  meter.setActiveOwner({ attemptId: "att-2", owner: "worker-b", workId: "work-2" });

  expect(meter.consumeFact(inputEntered, TIME_HUNDRED)).toBe(true);
  expect(meter.consumeFact(turnOpened, TIME_ONE_TEN)).toBe(true);
  expect(meter.consumeFact(turnEnded, TIME_ONE_TWENTY)).toBe(true);
  expect(meter.consumeFact(delayedUsage, TIME_ONE_THIRTY)).toBe(true);

  const snap = meter.snapshot(TIME_ONE_THIRTY);
  expect(snap.attempts["att-1"]).toMatchObject({
    attemptId: "att-1",
    owner: "worker-a",
    workId: "work-1",
    turnsOpened: 1,
    turnsEnded: 1,
    tokens: TOKENS_BURNED,
    spendUsd: 0,
    provenances: ["result.usage"],
  });
  expect(snap.attempts["att-2"]).toBeUndefined();
});

test("fleet meter deduplicates measurements and resets cumulative baselines per scope and generation", () => {
  const meter = createFleetMeterConsumer({
    catalog: METER_CATALOG,
    initialOwner: { attemptId: "att-1", owner: "worker-a" },
    baselineMode: "observe-first",
  });
  const duplicate = spendFact("u2", 1, { scope: "sess-a", quantity: COST_NEXT_A });
  const readings = [
    spendFact("u1", 1, { scope: "sess-a", quantity: COST_BASE_A }),
    duplicate,
    spendFact("u3", 1, { scope: "sess-b", quantity: COST_BASE_B }),
    spendFact("u4", 1, { scope: "sess-b", quantity: COST_NEXT_B }),
    spendFact("u5", 2, { scope: "sess-a", quantity: COST_GEN2_BASE }),
    spendFact("u6", 2, { scope: "sess-a", quantity: COST_GEN2_NEXT }),
  ];

  let clock = STEP_TEN;
  for (const reading of readings) {
    expect(meter.consumeFact(reading, clock)).toBe(true);
    clock += STEP_TEN;
  }
  expect(meter.consumeFact(duplicate, clock)).toBe(false);
  const attempt = meter.snapshot(clock).attempts["att-1"];
  expect(attempt?.spendUsd).toBeCloseTo(EXPECTED_CUMULATIVE_USD, FLOAT_PRECISION);
});

test("fleet meter never bills context snapshots as spend or token burn", () => {
  const meter = createFleetMeterConsumer({
    catalog: METER_CATALOG,
    initialOwner: { attemptId: "att-1", owner: "worker-a" },
  });
  const contextSnap = makeFact("c1", "usage", {
    payload: {
      quantity: CONTEXT_TOKENS,
      unit: "tokens",
      scope: "1:turn:1",
      mode: "snapshot",
      measurement: "context",
      provenance: "seatd_context_tokens",
    },
  });
  const bogusSpend = makeFact("c2", "usage", {
    payload: {
      quantity: CONTEXT_TOKENS,
      unit: "USD",
      scope: "1:turn:1",
      mode: "incremental",
      measurement: "spend",
      provenance: "seatd_context_tokens",
    },
  });
  const tokenSpend = makeFact("c3", "usage", {
    payload: {
      quantity: BOGUS_TOKENS,
      unit: "tokens",
      scope: "1:turn:1",
      mode: "incremental",
      measurement: "spend",
      provenance: "bad-adapter",
    },
  });

  expect(meter.consumeFact(contextSnap, STEP_TEN)).toBe(true);
  expect(meter.consumeFact(bogusSpend, STEP_TEN + STEP_TEN)).toBe(false);
  expect(meter.consumeFact(tokenSpend, STEP_FIFTY)).toBe(false);

  const snap = meter.snapshot(STEP_FIFTY);
  expect(snap.attempts["att-1"]).toMatchObject({ tokens: 0, spendUsd: 0, contextTokens: CONTEXT_TOKENS });
  expect(snap.rejections.map((entry) => entry.factId)).toEqual(["c2", "c3"]);
});

test("self-started turns bind at observation and count only once at consumption", () => {
  const owner = { attemptId: "first", owner: "a" };
  const meter = createFleetMeterConsumer({
    catalog: METER_CATALOG,
    initialOwner: owner,
    baselineMode: "zero",
  });
  const opening = makeFact("self", "turnOpened", { payload: { turn: "t", opener: null } });
  expect(meter.recordTurnEntry(opening)).toEqual(owner);
  meter.setActiveOwner({ attemptId: "next", owner: "b" });
  expect(meter.recordTurnEntry(opening)).toEqual(owner);
  expect(meter.consumeFact(opening, TIME_HUNDRED)).toBe(true);
  expect(meter.consumeFact(spendFact("cost", 1, { scope: "t", quantity: 1 }), TIME_ONE_TEN)).toBe(true);
  expect(meter.snapshot().attempts.first).toMatchObject({ turnsOpened: 1, spendUsd: 1 });
  expect(meter.snapshot().attempts.next).toBeUndefined();
});

test("a reused input id binds to the new generation, including late replays", () => {
  const meter = createFleetMeterConsumer({ catalog: METER_CATALOG, baselineMode: "zero" });
  for (const generation of [1, 2]) {
    const owner = { attemptId: `a${generation}`, owner: `worker${generation}` };
    const turn = `turn${generation}`;
    meter.setActiveOwner(owner);
    const input = makeFact(`in${generation}`, "input", {
      generation,
      payload: { input: "same", status: "entered" },
    });
    expect(meter.recordTurnEntry(input)).toEqual(owner);
    expect(meter.consumeFact(input, TIME_HUNDRED)).toBe(true);
    const opening = makeFact(turn, "turnOpened", { generation, payload: { turn, opener: "same" } });
    meter.consumeFact(opening, TIME_ONE_TEN);
    meter.consumeFact(
      spendFact(`cost${generation}`, generation, { scope: turn, quantity: 1 }),
      TIME_ONE_TWENTY,
    );
  }
  const late = makeFact("late", "input", { payload: { input: "same", status: "entered" } });
  expect(meter.recordTurnEntry(late)?.attemptId).toBe("a1");
  expect(meter.snapshot().records.map((record) => record.attemptId)).toEqual(["a1", "a2"]);
});

test("a dispatched turn belongs to the owner at confirmed entry", () => {
  const meter = createFleetMeterConsumer({
    catalog: METER_CATALOG,
    initialOwner: { attemptId: "early", owner: "worker-a", workId: "work-1" },
  });
  const opening = makeFact("opened", "turnOpened", { payload: { turn: "turn", opener: "in" } });
  expect(meter.consumeFact(opening, TIME_HUNDRED)).toBe(true);
  const usage = makeFact("pre-entry", "usage", {
    parents: ["opened"],
    payload: {
      quantity: TOKENS_BURNED,
      measurement: "tokens",
      unit: "tokens",
      scope: "session",
      mode: "incremental",
      provenance: "session/prompt",
    },
  });
  const context = makeFact("context", "usage", {
    payload: {
      quantity: CONTEXT_TOKENS,
      measurement: "context",
      unit: "tokens",
      scope: "turn",
      mode: "snapshot",
      provenance: "usage_update",
    },
  });
  expect(meter.consumeFact(usage, TIME_HUNDRED)).toBe(true);
  expect(meter.consumeFact(context, TIME_HUNDRED)).toBe(true);
  expect(meter.snapshot().records).toEqual([]);
  const owner = { attemptId: "current", owner: "worker-b", workId: "work-2" };
  meter.setActiveOwner(owner);
  const entry = makeFact("entry", "input", {
    parents: ["opened"],
    payload: { input: "in", turn: "turn", status: "entered" },
  });
  expect(meter.recordTurnEntry(entry)).toEqual(owner);
  expect(meter.consumeFact(entry, TIME_ONE_TEN)).toBe(true);
  const { attempts } = meter.snapshot(TIME_ONE_TWENTY);
  expect(attempts.current).toMatchObject({
    turnsOpened: 1,
    tokens: TOKENS_BURNED,
    contextTokens: CONTEXT_TOKENS,
  });
  expect(meter.consumeFact(usage, TIME_ONE_THIRTY)).toBe(false);
  expect(meter.snapshot().records.map((record) => record.owner)).toEqual(["worker-b", "worker-b"]);
  expect(attempts.early).toBeUndefined();
});
