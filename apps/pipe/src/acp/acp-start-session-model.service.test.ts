import { expect, test } from "bun:test";
import { createCcdSessionMgmtFake, textReply } from "./_ccd-session-mgmt-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { mcpReplyTextOf } from "./acp-start-session-model.policy.ts";
import { enforceStartSessionModel } from "./acp-start-session-model.service.ts";

/*
 * Behavior tests for `enforceStartSessionModel`: verifies that `seatd-pipe` leaves honored models alone, switches
 * first and then stops, clears and restarts when Desktop ignores a requested model (e.g. non-Anthropic parent
 * launching `claude-haiku-5-5`), and, when `set_session_model` fails, leaves the brief running and says so.
 */

function startSessionCall(args: JsonRecord): JsonRecord {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "start_session", arguments: args },
  };
}

test("leaves start_session untouched when Desktop honors the requested model (ignoring [1m] suffix)", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({ actualModel: "claude-haiku-5-5[1m]" });
  const initialReply = textReply('Started session "Research" (session_id: local_abc-123, name: r1).');
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "claude-haiku-5-5",
      prompt: "Do research",
      background: "Context here",
    }),
    reply: initialReply,
    forward,
    sleep,
  });
  expect(out).toBe(initialReply);
  expect(calls.map((entry) => entry.tool)).toEqual(["ccd_session_mgmt.get_session"]);
});

test("switches the model, then stops, clears and restarts the brief when Desktop silently drops it", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-antigravity--gem-4-neon[1m]",
  });
  const initialReply = textReply('Started session "Deep Research" (session_id: local_abc-123, name: eli-1).');
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "claude-haiku-5-5",
      prompt: "Research live protocols.",
      background: "Bridging agy ACP to Claude Desktop.",
    }),
    reply: initialReply,
    forward,
    sleep,
  });
  expect(calls.map((entry) => entry.tool)).toEqual([
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.set_session_model",
    "ccd_session_mgmt.stop_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.clear_session",
    "ccd_session_mgmt.send_message",
    "ccd_session_mgmt.get_session",
  ]);
  expect(calls[2]?.args).toEqual(
    wireObject([
      ["session_id", "local_abc-123"],
      ["model", "claude-haiku-5-5"],
    ]),
  );
  expect(stringField(calls[6]?.args, "message")).toBe(
    "Background:\nBridging agy ACP to Claude Desktop.\n\nTask:\nResearch live protocols.",
  );
  expect(mcpReplyTextOf(out)).toContain(
    'switched model from "claude-antigravity--gem-4-neon[1m]" to "claude-haiku-5-5"',
  );
});

test("a model asked for by the name Desktop shows it under is set by the id its picker knows", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({ actualModel: "claude-fable-5-2[1m]" });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "claude-antigravity--gem-4-carbon[1m]",
      prompt: "Review the branch.",
      background: "A read-only review.",
    }),
    reply: textReply('Started session "Review" (session_id: local_abc-123, name: review).'),
    forward,
    sleep,
  });

  const switched = calls.find((entry) => entry.tool === "ccd_session_mgmt.set_session_model");
  expect(stringField(switched?.args, "model")).toBe("claude-antigravity--gem-4-carbon");
  expect(calls.map((entry) => entry.tool)).toContain("ccd_session_mgmt.send_message");
  expect(mcpReplyTextOf(out)).not.toContain("failed");
});

test("leaves the brief running and warns when set_session_model refuses the requested model", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-antigravity--gem-4-neon[1m]",
    shouldFailSetModel: true,
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "bad-model",
      prompt: "Do work",
    }),
    reply: textReply('Started session "Test" (session_id: local_abc-123).'),
    forward,
    sleep,
  });
  expect(calls.map((entry) => entry.tool)).toEqual([
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.set_session_model",
  ]);
  expect(mcpReplyTextOf(out)).toContain('Unknown model "bad-model"');
  expect(mcpReplyTextOf(out)).toContain("the brief goes on running");
});

test("skips proposals, offers kept here, forks, and cloud starts without touching ccd_session_mgmt", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-antigravity--gem-4-neon[1m]",
  });
  const reply = textReply('Proposed session "Card" (task_id: task_12345678).');
  for (const args of [
    { initiation: "own_initiative", context: "fresh", model: "claude-haiku-5-5", prompt: "Later" },
    { initiation: "offer", context: "fresh", model: "claude-haiku-5-5", prompt: "On a card" },
    { initiation: "user_asked", context: "fork", model: "claude-haiku-5-5", prompt: "Forked" },
    {
      initiation: "user_asked",
      context: "fresh",
      target: "cloud",
      model: "claude-haiku-5-5",
      prompt: "Cloud",
    },
  ]) {
    const out = await enforceStartSessionModel({
      serverName: "ccd_session",
      message: startSessionCall(args),
      reply,
      forward,
      sleep,
    });
    expect(out).toBe(reply);
  }
  expect(calls).toHaveLength(0);
});

test("enforces both model and effort when Desktop silently drops both", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-antigravity--gem-4-neon[1m]",
    actualEffort: "medium",
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "claude-opus-5-5",
      effort: "high",
      prompt: "Review PR #22",
    }),
    reply: textReply('Started session "Opus Review" (session_id: local_abc-123).'),
    forward,
    sleep,
  });
  expect(calls.map((entry) => entry.tool)).toEqual([
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.set_session_model",
    "ccd_session_mgmt.set_session_effort",
    "ccd_session_mgmt.stop_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.clear_session",
    "ccd_session_mgmt.send_message",
    "ccd_session_mgmt.get_session",
  ]);
  expect(calls[3]?.args).toEqual(
    wireObject([
      ["session_id", "local_abc-123"],
      ["effort", "high"],
    ]),
  );
  expect(mcpReplyTextOf(out)).toContain('effort from "medium" to "high"');
});

test("enforces effort alone when Desktop honors model but caps effort", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-opus-5-5[1m]",
    actualEffort: "medium",
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "user_asked",
      context: "fresh",
      model: "claude-opus-5-5",
      effort: "max",
      prompt: "Deep audit",
    }),
    reply: textReply('Started session "Audit" (session_id: local_abc-123).'),
    forward,
    sleep,
  });
  expect(calls.map((entry) => entry.tool)).toEqual([
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.set_session_effort",
    "ccd_session_mgmt.stop_session",
    "ccd_session_mgmt.get_session",
    "ccd_session_mgmt.clear_session",
    "ccd_session_mgmt.send_message",
  ]);
  expect(mcpReplyTextOf(out)).toContain('effort from "medium" to "max"');
});

test("enforces the model on an offer the user started as a new session", async () => {
  const { calls, forward, sleep } = createCcdSessionMgmtFake({
    actualModel: "claude-antigravity--gem-4-neon[1m]",
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({
      initiation: "offer",
      context: "fresh",
      model: "claude-haiku-5-5",
      prompt: "Fix the flaky test.",
    }),
    reply: textReply('Started session "Flaky" (session_id: local_offer-1, name: f1).'),
    forward,
    sleep,
  });
  expect(calls.map((entry) => entry.tool)).toContain("ccd_session_mgmt.set_session_model");
  expect(mcpReplyTextOf(out)).toContain('to "claude-haiku-5-5"');
});
