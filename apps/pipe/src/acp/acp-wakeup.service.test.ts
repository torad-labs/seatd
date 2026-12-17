import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * End-to-end pure session tests for reactive between-turn support on `seatd-pipe --acp`:
 * - Path B: between-turn ACP `session/update` notifications, drawn once `agy`'s transcript says it is at work, and
 *   `usage_update` context accounting;
 * - The backgrounded-`run_command` flows live in `acp-wakeup-background-labels.test.ts`.
 */

const LIVE_USED = 45_000;
const LIVE_WINDOW = 500_000;
const FAST_IDLE_MS = 25;

test("Path B: draws between-turn ACP updates in a turn once the transcript shows agy at work, and applies usage_update", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    unsolicitedIdleMs: FAST_IDLE_MS,
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);

  agy.emit(updateEnvelope({ sessionUpdate: "usage_update", used: LIVE_USED, size: LIVE_WINDOW }));
  const reply = "Scheduled timer fired.";
  agy.emit(updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }));
  // ACP alone opens no turn; the transcript's reply, read after it, says agy went on by itself and ends the turn.
  await linesRead();
  transcript.emit({ kind: "planner", thinking: "", content: reply, toolCalls: [], usage: undefined });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));

  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;

  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle"]);
  const assistant = harness.emitted.find((line): line is JsonRecord => line.type === "assistant");
  expect(JSON.stringify(assistant)).toContain(reply);
  const ctxBody = recordField(
    recordField(findControlReply(harness.emitted, "ctx-1"), "response"),
    "response",
  );
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result?.seatd_context_tokens).toBe(LIVE_USED);
  expect(result).not.toHaveProperty("seatd_usage_source");
  expect(ctxBody?.totalTokens).toBe(LIVE_USED);
  expect(ctxBody?.maxTokens).toBe(LIVE_WINDOW);
});
