import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { createAgentTurnAdapter } from "./agent-turn-adapter.service.ts";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import type { PipeDriver } from "./pipe-adapter.port.ts";
import type { DriverResult } from "./pipe-adapter.types.ts";

function findFact(facts: readonly AdapterFact[], name: string): AdapterFact | undefined {
  return facts.find((fact) => fact.name === name);
}

function receiptOf(fact: AdapterFact | undefined): Record<string, unknown> {
  const receipt = fact?.payload.receipt;
  if (!isObject(receipt)) {
    throw new Error("expected receipt object on application fact");
  }
  return receipt;
}

const CODEX_INIT_LINE = '{"type":"system","subtype":"init","model":"codex-5","session_id":"codex-ckpt-9"}\n';
const CODEX_OPEN_LINE =
  '{"type":"assistant","user_message_uuid":"act-codex-1","message":{"content":[{"type":"tool_use","id":"tool-1","name":"bash","input":{"cmd":"bun test"}}]}}\n';
const CODEX_DONE_LINE =
  '{"type":"result","subtype":"success","is_error":false,"result":"Tests fixed.","session_id":"codex-ckpt-9","usage":{"input_tokens":50,"output_tokens":10}}\n';
const CLAUDE_OPEN_LINE = `${JSON.stringify(
  Object.fromEntries([
    ["type", "assistant"],
    ["user_message_uuid", "act-claude-1"],
    ["message", { content: [{ type: "text", text: "Working" }] }],
  ]),
)}\n`;
/** A turn the program began itself, told in the same read as the end of the one before it. */
const CODEX_SELF_STARTED_LINE =
  '{"type":"result","subtype":"success","is_error":false,"result":"Woke up.","session_id":"codex-ckpt-9","usage":{"input_tokens":500,"output_tokens":1}}\n';
const CLAUDE_STEERED_LINES =
  '{"type":"user","uuid":"st-1","isReplay":true}\n' +
  '{"type":"result","subtype":"success","is_error":false,"result":"Shorter","user_message_uuid":"st-1","usage":{"input_tokens":10,"output_tokens":1}}\n';
const CLAUDE_CANCEL_LINE =
  '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Interrupted","usage":{"input_tokens":20,"output_tokens":2}}\n';

/** What the host asks of `driver` in its first generation. */
function hostAct(
  driver: PipeDriver,
  action: Pick<Parameters<PipeDriver["act"]>[0], "id" | "name" | "payload">,
): Promise<DriverResult> {
  return driver.act({ generation: 1, actor: "host", ...action });
}

test("Codex stream session correlates prompt, provenance, tool, steer fencing, and receipt", async () => {
  const adapter = createAgentTurnAdapter(claudeStreamAdapter("host", "codex"), {
    checkpoint: "codex-ckpt-9",
  });
  await adapter.driver.initialize(1);
  await adapter.driver.receive({ generation: 1, chunk: CODEX_INIT_LINE });

  const prompted = await hostAct(adapter.driver, {
    id: "act-codex-1",
    name: "prompt",
    payload: { brief: "Fix test" },
  });
  const concurrent = await hostAct(adapter.driver, {
    id: "act-codex-2",
    name: "prompt",
    payload: { brief: "Extra" },
  });
  expect(prompted.outcome).toBe("accepted");
  expect(concurrent.outcome).toBe("refused");

  const opened = await adapter.driver.receive({ generation: 1, chunk: CODEX_OPEN_LINE });
  expect(findFact(opened.facts, "turn.started")?.payload).toMatchObject({
    id: "act-codex-1",
    model: "codex-5",
    checkpoint: "codex-ckpt-9",
  });
  expect(findFact(opened.facts, "turn.tool")?.payload.tool).toBe("bash");

  const badSteer = await hostAct(adapter.driver, {
    id: "st-bad",
    name: "steer",
    payload: { turnActionId: "stale", guidance: "no" },
  });
  const queuingSteer = await hostAct(adapter.driver, {
    id: "st-queue",
    name: "steer",
    payload: { turnActionId: "act-codex-1", guidance: "minimal" },
  });
  expect(badSteer.outcome).toBe("refused");
  expect(queuingSteer.outcome).toBe("refused");
  expect(queuingSteer.reason).toContain("in-turn steering");

  const done = await adapter.driver.receive({
    generation: 1,
    chunk: CODEX_DONE_LINE + CODEX_SELF_STARTED_LINE,
  });
  expect(findFact(done.facts, "turn.completed")?.payload).toMatchObject({
    id: "act-codex-1",
    outcome: "completed",
  });
  const receipt = receiptOf(findFact(done.facts, "application"));
  expect(receipt.model).toBe("codex-5");
  expect(receipt.lastSteer).toBeUndefined();
  expect(receipt.usage).toEqual({ quantity: 60, unit: "tokens", measurement: "tokens" });
});

function switchModel(driver: PipeDriver): Promise<DriverResult> {
  return driver.act({
    generation: 1,
    id: "hijack-1",
    actor: "host",
    name: "switchModel",
    payload: { model: "x" },
  });
}

test("Claude-stream session supports targeted steer, cancelTurn without killing seat, and refuses hijack", async () => {
  const adapter = createAgentTurnAdapter(claudeStreamAdapter("host", "claude-stream"), {
    model: "claude-opus",
    checkpoint: "ckpt-claude-1",
  });
  await adapter.driver.initialize(1);

  expect((await switchModel(adapter.driver)).outcome).toBe("refused");

  await adapter.driver.act({
    generation: 1,
    id: "act-claude-1",
    actor: "host",
    name: "prompt",
    payload: { brief: "Draft" },
  });
  await adapter.driver.receive({ generation: 1, chunk: CLAUDE_OPEN_LINE });

  const steer = await adapter.driver.act({
    generation: 1,
    id: "st-1",
    actor: "host",
    name: "steer",
    payload: { turnActionId: "act-claude-1", guidance: "Be concise" },
  });
  const cancel = await adapter.driver.act({
    generation: 1,
    id: "cancel-1",
    actor: "host",
    name: "cancelTurn",
    payload: { turnActionId: "act-claude-1", reason: "user requested stop" },
  });
  expect(steer.outcome).toBe("accepted");
  expect(cancel.outcome).toBe("accepted");
  expect(cancel.input.some((line) => line.includes("interrupt"))).toBe(true);

  const ended = await adapter.driver.receive({
    generation: 1,
    chunk: CLAUDE_STEERED_LINES + CLAUDE_CANCEL_LINE,
  });
  expect(findFact(ended.facts, "turn.completed")?.payload).toMatchObject({
    id: "act-claude-1",
    outcome: "cancelled",
    detail: "user requested stop",
  });
  expect(receiptOf(findFact(ended.facts, "application"))).toMatchObject({
    lastSteer: { action: "st-1", actor: "host" },
    usage: { quantity: 33 },
  });
  const next = await adapter.driver.act({
    generation: 1,
    id: "act-claude-2",
    actor: "host",
    name: "prompt",
    payload: { brief: "Next" },
  });
  expect(next.outcome).toBe("accepted");
});
