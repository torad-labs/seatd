import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { createAcpAdapter } from "./acp/acp-adapter.service.ts";
import { AGENT_TURN_INTERFACE } from "./agent-turn.policy.ts";
import { type AgentTurnAdapter, createAgentTurnAdapter } from "./agent-turn-adapter.service.ts";

function rpcLine(payload: Record<string, unknown>): string {
  return `${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`;
}

function findFact(facts: readonly AdapterFact[], name: string): AdapterFact | undefined {
  return facts.find((fact) => fact.name === name);
}

function parsedRequestId(line: string | undefined): number {
  const parsed: unknown = JSON.parse(line ?? "{}");
  if (!isObject(parsed) || typeof parsed.id !== "number") {
    throw new Error("expected numeric JSON-RPC request id");
  }
  return parsed.id;
}

function receiptOf(fact: AdapterFact | undefined): Record<string, unknown> {
  const receipt = fact?.payload.receipt;
  if (!isObject(receipt)) {
    throw new Error("expected receipt object on application fact");
  }
  return receipt;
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
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"clean":true}' } },
      },
    })
  );
}

test("ACP session runs correlated prompt, fenced steer, tool facts, and completion receipt", async () => {
  const adapter = createAgentTurnAdapter(createAcpAdapter({ owner: "host", cwd: "/tmp" }), {
    model: "gemini-pro",
  });
  expect(adapter.catalog.interfaces).toContain(AGENT_TURN_INTERFACE);
  expect((await openAcpSession(adapter, "sess-acp-1"))?.payload.status).toBe("ready");

  const prompted = await adapter.driver.act({
    generation: 1,
    id: "act-acp-1",
    actor: "host",
    name: "prompt",
    payload: { brief: "Check status", context: { repo: "seatd" }, expectedSchema: { type: "object" } },
  });
  expect(prompted.outcome).toBe("accepted");
  expect(findFact(prompted.facts, "turn.started")?.payload).toMatchObject({
    id: "act-acp-1",
    generation: 1,
    model: "gemini-pro",
    checkpoint: "sess-acp-1",
  });

  const badSteer = await adapter.driver.act({
    generation: 1,
    id: "steer-bad",
    actor: "host",
    name: "steer",
    payload: { turnActionId: "act-other", guidance: "ignore" },
  });
  const queuingSteer = await adapter.driver.act({
    generation: 1,
    id: "steer-queue",
    actor: "host",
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
});

test("ACP session cancels fenced turn without killing seat and refuses launcher hijack", async () => {
  const adapter = createAgentTurnAdapter(createAcpAdapter({ owner: "host", cwd: "/tmp" }));
  expect((await openAcpSession(adapter, "sess-acp-2"))?.payload.status).toBe("ready");

  for (const forbidden of ["switchModel", "set_model", "open", "launcherTakeover", "permission", "input"]) {
    const denied = await adapter.driver.act({
      generation: 1,
      id: `hijack-${forbidden}`,
      actor: "host",
      name: forbidden,
      payload: { model: "other", text: "raw" },
    });
    expect(denied.outcome).toBe("refused");
    expect(denied.reason).toContain("launcher control");
  }

  const prompted = await adapter.driver.act({
    generation: 1,
    id: "act-acp-2",
    actor: "host",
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

  const cancelled = await adapter.driver.act({
    generation: 1,
    id: "cancel-acp-2",
    actor: "host",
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
  // The size of the context is no count of what the turn used.
  expect(receiptOf(findFact(afterCancel.facts, "application")).usage).toBeUndefined();
});
