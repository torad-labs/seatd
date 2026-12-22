import { expect, test } from "bun:test";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { createFleetMeterConsumer } from "./fleet-meter.service.ts";

const INPUT_TOKENS = 100;
const OUTPUT_TOKENS = 50;
const TOTAL_CLAUDE_TOKENS = 150;
const CLAUDE_COST_USD = 0.12;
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
      ["uuid", "271fd683-d1cd-4f1a-aecf-c8526ab09319"],
      ["user_message_uuid", "in-claude-1"],
      ["session_id", "cs-1"],
      ["total_cost_usd", CLAUDE_COST_USD],
      ["result", "all passed"],
      ["usage", usage],
    ]),
  )}\n`;
}

test("fleet meter tracks overlapping prompt wait intervals and consumes real claudeStreamAdapter facts", async () => {
  const adapter = claudeStreamAdapter("worker-a");
  expect((await adapter.driver.initialize(1)).outcome).toBe("accepted");
  const meter = createFleetMeterConsumer({
    catalog: adapter.catalog,
    initialOwner: { attemptId: "att-claude", owner: "worker-a" },
    baselineMode: "zero",
  });
  const act = await adapter.driver.act({
    generation: 1,
    id: "in-claude-1",
    actor: "worker-a",
    name: "input",
    payload: { text: "run tests" },
  });
  for (const fact of act.facts) {
    meter.consumeFact(fact, TIME_HUNDRED);
  }
  const openObs = await adapter.driver.receive({ generation: 1, chunk: claudePromptChunk() });
  let clock = TIME_THOUSAND;
  for (const fact of openObs.facts) {
    meter.recordTurnEntry(fact);
    meter.consumeFact(fact, clock);
    clock += STEP_FIFTY;
  }
  expect(meter.snapshot(TIME_FIFTEEN_HUNDRED).attempts["att-claude"]).toMatchObject({
    openQuestions: 1,
    openApprovals: 1,
  });
  const endObs = await adapter.driver.receive({ generation: 1, chunk: claudeEndChunk() });
  for (const fact of endObs.facts) {
    meter.consumeFact(fact, TIME_TWO_THOUSAND);
  }
  const finalAttempt = meter.snapshot(TIME_TWENTY_FIVE_HUNDRED).attempts["att-claude"];
  expect(finalAttempt).toMatchObject({
    turnsOpened: 1,
    turnsEnded: 1,
    tokens: TOTAL_CLAUDE_TOKENS,
    openQuestions: 0,
    openApprovals: 0,
  });
  expect(finalAttempt?.spendUsd).toBeCloseTo(CLAUDE_COST_USD, FLOAT_PRECISION);
  expect(finalAttempt?.humanWaitMs).toBeGreaterThan(0);
  await adapter.driver.close();
});
