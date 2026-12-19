import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Crash-recovery tests for `seatd-pipe --acp`: when `agy acp` exits unexpectedly between turns, the bridge detaches
 * the dead handle and transparently respawns + calls `session/resume` with Desktop's MCP servers on the next turn.
 */

function createResumableAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: {} };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

test("recovers after agy acp exits unexpectedly by respawning and resuming with MCP servers", async () => {
  const firstAgy = createResumableAgy();
  const secondAgy = createResumableAgy();
  let spawnCount = 0;
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: firstAgy,
  });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawnCount += 1;
      let target = secondAgy;
      if (spawnCount === 1) {
        target = firstAgy;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-recover", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First turn" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);

  firstAgy.closeIncoming();
  await Promise.resolve();
  await Promise.resolve();

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second turn" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(spawnCount).toBe(2);
  expect(secondAgy.calls.some((call) => call.method === "session/new")).toBe(false);
  expect(secondAgy.calls.find((call) => call.method === "session/resume")?.params).toMatchObject({
    sessionId: "agy-sess-1",
    mcpServers: [expect.objectContaining({ name: "ccd_session" })],
  });
  expect(secondAgy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
  expect(harness.emitted.filter((line) => line.type === "system" && line.subtype === "init")).toHaveLength(1);
});

/** `agy` that emits a process log line in its prompt, then waits unanswered, for a crash to end it. */
function createLoggingCrashAgy(): {
  readonly agy: FakeAgy;
  readonly prompt: PromiseWithResolvers<AcpAnswer>;
} {
  const prompt = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: {} };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      // A process log line with no sessionId: a diagnostic, not drawn prompt work.
      self.emit({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level: "info", data: "A log line." },
      });
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  return { agy, prompt };
}

test("a process notifications/message log line does not suppress mid-turn crash recovery", async () => {
  const { agy: firstAgy, prompt } = createLoggingCrashAgy();
  const secondAgy = createResumableAgy();
  let spawnCount = 0;
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: firstAgy,
  });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawnCount += 1;
      let target = secondAgy;
      if (spawnCount === 1) {
        target = firstAgy;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-recover", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First turn" } });
  await waitUntil(() => firstAgy.calls.some((call) => call.method === "session/prompt"), "prompt sent");
  await waitUntil(
    () => harness.emitted.some((frame) => frame.subtype === "informational"),
    "process log line reaches Desktop",
  );
  firstAgy.closeIncoming();
  prompt.resolve({ kind: "ended" });
  await waitUntil(
    () => secondAgy.calls.filter((call) => call.method === "session/prompt").length === 1,
    "prompt resent to the reopened agy",
  );
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1, "turn result");
  stdin.end();
  await running;

  expect(spawnCount).toBe(2);
  expect(secondAgy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result?.is_error).toBe(false);
  expect(result?.user_message_uuid).toBe("u-1");
});
