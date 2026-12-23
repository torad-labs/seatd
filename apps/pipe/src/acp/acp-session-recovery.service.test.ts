import { expect, test } from "bun:test";
import { loseAgy } from "./_acp-adopt-helpers.ts";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Crash-recovery tests for `seatd-pipe --agy`: when `agy` is lost, the bridge starts another and goes on with the same
 * conversation, Desktop's MCP servers registered for it, without the person doing anything.
 */

function createResumableAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

test("after agy is lost between turns, the next message goes on with the same conversation and its MCP servers", async () => {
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
      return { connection: target.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-recover", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First turn" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);

  await loseAgy(harness, firstAgy);

  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second turn" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(spawnCount).toBe(2);
  expect(secondAgy.calls.some((call) => call.method === "open")).toBe(false);
  expect(secondAgy.calls.find((call) => call.method === "reopen")?.params.sessionId).toBe("agy-sess-1");
  expect(harness.registrations.at(-1)?.map((server) => server.name)).toEqual(["ccd_session"]);
  expect(secondAgy.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
  expect(harness.emitted.filter((line) => line.type === "system" && line.subtype === "init")).toHaveLength(1);
});

test("a message agy is lost with before it did anything is given again, and answered once", async () => {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const firstAgy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return prompt.promise;
  });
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
      return { connection: target.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-recover", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First turn" } });
  await waitUntil(() => firstAgy.calls.some((call) => call.method === "prompt"), "prompt sent");
  firstAgy.closeIncoming();
  prompt.resolve({ kind: "ended" });
  await waitUntil(
    () => secondAgy.calls.filter((call) => call.method === "prompt").length === 1,
    "prompt resent to the reopened agy",
  );
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1, "turn result");
  stdin.end();
  await running;

  expect(spawnCount).toBe(2);
  expect(secondAgy.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result?.is_error).toBe(false);
  expect(result?.user_message_uuid).toBe("u-1");
});
