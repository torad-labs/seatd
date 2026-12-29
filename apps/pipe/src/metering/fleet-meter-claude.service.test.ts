import { expect, test } from "bun:test";
import { claudeStreamAdapter } from "../drivers/claude-stream-adapter.service.ts";
import { FleetMeter } from "./fleet-meter.service.ts";
import { SeatMeter } from "./seat-meter.service.ts";

const INPUT_TOKENS = 100;
const OUTPUT_TOKENS = 50;
const TOTAL_CLAUDE_TOKENS = 150;
const CLAUDE_COST_USD = 0.12;
const EARLIER_COST_USD = 0.02;
const FLOAT_PRECISION = 6;
const STEP_FIFTY = 50;
const TIME_HUNDRED = 100;
const TIME_THOUSAND = 1000;
const TIME_FIFTEEN_HUNDRED = 1500;
const TIME_TWO_THOUSAND = 2000;
const TIME_TWENTY_FIVE_HUNDRED = 2500;

function claudePromptChunk(): string {
  const reqQ = Object.fromEntries([
    ["type", "control_request"],
    ["request_id", "req-q1"],
    [
      "request",
      Object.fromEntries([
        ["subtype", "can_use_tool"],
        ["tool_name", "AskUserQuestion"],
        ["tool_use_id", "call-q1"],
        ["input", { questions: [] }],
      ]),
    ],
  ]);
  const reqP = Object.fromEntries([
    ["type", "control_request"],
    ["request_id", "req-p1"],
    [
      "request",
      Object.fromEntries([
        ["subtype", "can_use_tool"],
        ["tool_name", "Bash"],
        ["tool_use_id", "call-p1"],
        ["input", { command: "echo ok" }],
      ]),
    ],
  ]);
  const userLine = JSON.stringify({
    type: "user",
    uuid: "in-claude-1",
    message: { role: "user", content: "run" },
  });
  return `${userLine}\n${JSON.stringify(reqQ)}\n${JSON.stringify(reqP)}\n`;
}

function claudeEndChunk(): string {
  const usage = Object.fromEntries([
    ["input_tokens", INPUT_TOKENS],
    ["output_tokens", OUTPUT_TOKENS],
  ]);
  return `${JSON.stringify(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", "success"],
      ["is_error", false],
      ["user_message_uuid", "in-claude-1"],
      ["session_id", "cs-1"],
      ["total_cost_usd", CLAUDE_COST_USD],
      ["result", "all passed"],
      ["usage", usage],
    ]),
  )}\n`;
}

test("the seat meter tracks overlapping prompt waits and the fleet meter bills their owner, from real claudeStreamAdapter facts", async () => {
  const adapter = claudeStreamAdapter("worker-a");
  expect((await adapter.driver.initialize(1)).outcome).toBe("accepted");
  const meter = new FleetMeter(adapter.catalog);
  const seat = new SeatMeter(adapter.catalog);
  const owner = { attemptId: "att-claude", owner: "worker-a" };
  meter.setActiveOwner(owner);
  const act = await adapter.driver.act({
    generation: 1,
    id: "in-claude-1",
    actor: "worker-a",
    name: "input",
    payload: { text: "run tests" },
  });
  for (const fact of act.facts) {
    meter.consumeFact(fact);
    seat.consumeFact(fact, TIME_HUNDRED);
  }
  const openObs = await adapter.driver.receive({ generation: 1, chunk: claudePromptChunk() });
  let clock = TIME_THOUSAND;
  for (const fact of openObs.facts) {
    meter.recordTurnEntry(fact);
    meter.consumeFact(fact);
    seat.consumeFact(fact, clock);
    clock += STEP_FIFTY;
  }
  expect(seat.totals(TIME_FIFTEEN_HUNDRED)).toMatchObject({
    openQuestions: 1,
    openApprovals: 1,
  });
  const endObs = await adapter.driver.receive({ generation: 1, chunk: claudeEndChunk() });
  // The program counts its cost up, so what this turn spent is told from an earlier count.
  for (const fact of endObs.facts.filter(({ payload }) => payload.measurement === "spend")) {
    const earlier = { ...fact, id: "earlier", payload: { ...fact.payload, quantity: EARLIER_COST_USD } };
    expect(meter.consumeFact(earlier)).toBe(true);
    seat.consumeFact(earlier, TIME_FIFTEEN_HUNDRED);
  }
  for (const fact of endObs.facts) {
    meter.consumeFact(fact);
    seat.consumeFact(fact, TIME_TWO_THOUSAND);
  }
  const { records } = meter.snapshot();
  expect(records).toMatchObject([
    { ...owner, measurement: "spend", delta: 0 },
    { ...owner, measurement: "tokens", delta: TOTAL_CLAUDE_TOKENS },
    { ...owner, measurement: "spend" },
  ]);
  expect(records.at(-1)?.delta).toBeCloseTo(CLAUDE_COST_USD - EARLIER_COST_USD, FLOAT_PRECISION);
  const totals = seat.totals(TIME_TWENTY_FIVE_HUNDRED);
  expect(totals).toMatchObject({
    turnsEnded: 1,
    tokens: TOTAL_CLAUDE_TOKENS,
    openQuestions: 0,
    openApprovals: 0,
  });
  expect(totals.spendUsd).toBeCloseTo(CLAUDE_COST_USD - EARLIER_COST_USD, FLOAT_PRECISION);
  expect(totals.humanWaitMs).toBeGreaterThan(0);
  await adapter.driver.close();
});
