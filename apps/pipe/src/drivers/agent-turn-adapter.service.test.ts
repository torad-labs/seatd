import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { findFact, hostAct, receiptOf } from "./_agent-turn-host.ts";
import { createAcpAdapter } from "./acp/acp-adapter.service.ts";
import { AGENT_TURN_INTERFACE } from "./agent-turn.policy.ts";
import { type AgentTurnAdapter, createAgentTurnAdapter } from "./agent-turn-adapter.service.ts";
import type { DriverResult } from "./pipe-adapter.types.ts";

function rpcLine(payload: Record<string, unknown>): string {
  return `${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`;
}

function fencedJson(payload: Record<string, unknown>): string {
  return ["```json", JSON.stringify(payload, null, 2), "```"].join("\n");
}

function parsedRequestId(line: string | undefined): number {
  const parsed: unknown = JSON.parse(line ?? "{}");
  if (!isObject(parsed) || typeof parsed.id !== "number") {
    throw new Error("expected numeric JSON-RPC request id");
  }
  return parsed.id;
}

async function openAcpSession(
  adapter: AgentTurnAdapter,
  sessionId: string,
): Promise<AdapterFact | undefined> {
  const init = await adapter.driver.initialize(1);
  const afterInit = await adapter.driver.receive({
    generation: 1,
    chunk: rpcLine({ id: parsedRequestId(init.input[0]), result: { protocolVersion: 1 } }),
  });
  const afterOpen = await adapter.driver.receive({
    generation: 1,
    chunk: rpcLine({ id: parsedRequestId(afterInit.input[0]), result: { sessionId } }),
  });
  return findFact(afterOpen.facts, "session");
}

function acpToolAndTextChunk(sessionId: string): string {
  return (
    rpcLine({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "git_status" } },
    }) +
    rpcLine({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
      },
    }) +
    rpcLine({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Summary:\n${fencedJson({ clean: true })}\n` },
        },
      },
    })
  );
}

async function runInvalidStructuredTurn(
  adapter: AgentTurnAdapter,
  expectedSchema: Fields,
): Promise<DriverResult> {
  const invalidPrompt = await hostAct(adapter.driver, {
    id: "act-acp-invalid-schema",
    name: "prompt",
    payload: { brief: "Check status again", expectedSchema },
  });
  await adapter.driver.receive({
    generation: 1,
    chunk: rpcLine({
      method: "session/update",
      params: {
        sessionId: "sess-acp-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: fencedJson({ clean: "not-boolean" }) },
        },
      },
    }),
  });
  return await adapter.driver.receive({
    generation: 1,
    chunk: rpcLine({ id: parsedRequestId(invalidPrompt.input[0]), result: { stopReason: "end_turn" } }),
  });
}

const CLEAN_SCHEMA: Fields = {
  type: "object",
  required: ["clean"],
  properties: { clean: { type: "boolean" } },
  additionalProperties: false,
};

test("ACP session runs correlated prompt, fenced steer, tool facts, and completion receipt", async () => {
  const adapter = createAgentTurnAdapter(createAcpAdapter({ owner: "host", cwd: "/tmp" }));
  expect(adapter.catalog.interfaces).toContain(AGENT_TURN_INTERFACE);
  expect((await openAcpSession(adapter, "sess-acp-1"))?.payload.status).toBe("ready");

  const prompted = await hostAct(adapter.driver, {
    id: "act-acp-1",
    name: "prompt",
    payload: { brief: "Check status", context: { repo: "seatd" }, expectedSchema: CLEAN_SCHEMA },
  });
  expect(prompted.outcome).toBe("accepted");
  expect(findFact(prompted.facts, "turn.started")?.payload).toMatchObject({
    id: "act-acp-1",
    generation: 1,
    checkpoint: "sess-acp-1",
  });

  const badSteer = await hostAct(adapter.driver, {
    id: "steer-bad",
    name: "steer",
    payload: { turnActionId: "act-other", guidance: "ignore" },
  });
  const queuingSteer = await hostAct(adapter.driver, {
    id: "steer-queue",
    name: "steer",
    payload: { turnActionId: "act-acp-1", guidance: "Check untracked" },
  });
  expect([badSteer.outcome, queuingSteer.outcome]).toEqual(["refused", "refused"]);
  expect(queuingSteer.reason).toContain("in-turn steering");

  const updates = await adapter.driver.receive({ generation: 1, chunk: acpToolAndTextChunk("sess-acp-1") });
  expect(updates.facts.filter((fact) => fact.name === "turn.tool").length).toBe(2);

  const finished = await adapter.driver.receive({
    generation: 1,
    chunk: rpcLine({
      id: parsedRequestId(prompted.input[0]),
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 25 } },
    }),
  });
  expect(findFact(finished.facts, "turn.completed")?.payload).toMatchObject({
    id: "act-acp-1",
    outcome: "completed",
    result: { clean: true },
  });
  expect(receiptOf(findFact(finished.facts, "application")).outcome).toBe("completed");

  const invalidFinished = await runInvalidStructuredTurn(adapter, CLEAN_SCHEMA);
  expect(findFact(invalidFinished.facts, "turn.completed")?.payload).toMatchObject({
    id: "act-acp-invalid-schema",
    outcome: "failed",
    detail: "structured turn output did not match expectedSchema",
  });
  expect(findFact(invalidFinished.facts, "turn.completed")?.payload.result).toBeUndefined();
});

test("ACP session cancels fenced turn without killing seat and refuses launcher hijack", async () => {
  const adapter = createAgentTurnAdapter(createAcpAdapter({ owner: "host", cwd: "/tmp" }));
  expect((await openAcpSession(adapter, "sess-acp-2"))?.payload.status).toBe("ready");

  for (const forbidden of ["switchModel", "set_model", "open", "launcherTakeover", "permission", "input"]) {
    const denied = await hostAct(adapter.driver, {
      id: `hijack-${forbidden}`,
      name: forbidden,
      payload: { model: "other", text: "raw" },
    });
    expect(denied.outcome).toBe("refused");
    expect(denied.reason).toContain("outside agent-turn interface");
  }

  const prompted = await hostAct(adapter.driver, {
    id: "act-acp-2",
    name: "prompt",
    payload: { brief: "Long running task" },
  });
  const unauthCancel = await adapter.driver.act({
    generation: 1,
    id: "cancel-unauth",
    actor: "intruder",
    name: "cancelTurn",
    payload: { turnActionId: "act-acp-2", reason: "forged" },
  });
  expect(unauthCancel.outcome).toBe("refused");

  const cancelled = await hostAct(adapter.driver, {
    id: "cancel-acp-2",
    name: "cancelTurn",
    payload: { turnActionId: "act-acp-2", reason: "superseded" },
  });
  expect(cancelled.outcome).toBe("accepted");
  expect(cancelled.input.some((line) => line.includes("session/cancel"))).toBe(true);

  const context = { sessionUpdate: "usage_update", used: 12, size: 100 };
  const afterCancel = await adapter.driver.receive({
    generation: 1,
    chunk:
      rpcLine({ method: "session/update", params: { sessionId: "sess-acp-2", update: context } }) +
      rpcLine({ id: parsedRequestId(prompted.input[0]), result: { stopReason: "cancelled" } }),
  });
  expect(findFact(afterCancel.facts, "turn.completed")?.payload).toMatchObject({
    id: "act-acp-2",
    outcome: "cancelled",
    detail: "superseded",
  });
  expect(findFact(afterCancel.facts, "application")?.payload.id).toBe("act-acp-2");
  expect(receiptOf(findFact(afterCancel.facts, "application")).usage).toBeUndefined();
});
