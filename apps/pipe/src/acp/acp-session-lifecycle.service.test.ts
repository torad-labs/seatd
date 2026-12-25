import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, AgyConnection, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Lifecycle tests for `seatd-pipe --agy`: the `<pid>.json` record lives from startup to EOF whether or not `agy`
 * opened; a failed open closes the agent it started and the next turn tries again; a dead `agy` releases the SDK
 * MCP calls it was waiting on.
 */

function healthyAgy(): FakeAgy {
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

function resultsOf(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => line.type === "result");
}

test("writes <pid>.json before agy opens and removes it at EOF though agy never opened", async () => {
  const opened = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy(() => opened.promise);
  const harness = createSessionHarness({ argv: ["--session-id=desktop-1"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => agy.calls.some((call) => call.method === "open"));
  const recordsBeforeAgy = [...harness.records];
  opened.resolve({ kind: "refused", message: "agy crashed" });
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.end();
  await running;

  expect(recordsBeforeAgy).toEqual([{ isBusy: false, sessionId: "desktop-1" }]);
  expect(harness.wasRemoved()).toBe(true);
});

test("a failed open closes the agent it started, and the next turn starts agy again", async () => {
  const broken = createFakeAgy(() => ({ kind: "refused", message: "agy crashed" }));
  let isBrokenClosed = false;
  const brokenConnection: AgyConnection = {
    ...broken.connection,
    close: (): void => {
      isBrokenClosed = true;
      broken.connection.close();
    },
  };
  const healthy = healthyAgy();
  const spawnOrder = [brokenConnection];
  let spawns = 0;
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: healthy });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      return { connection: spawnOrder.shift() ?? healthy.connection, reason: "" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => resultsOf(harness.emitted).length === 1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second" } });
  await waitUntil(() => resultsOf(harness.emitted).length === 2);
  stdin.end();
  await running;

  expect(isBrokenClosed).toBe(true);
  expect(spawns).toBe(2);
  expect(resultsOf(harness.emitted).map((line) => line.is_error)).toEqual([true, false]);
  expect(healthy.calls.filter((call) => call.method === "prompt")).toHaveLength(1);
});

test("an agy killed in the middle of its answer is said to have been killed, not to want a sign-in", async () => {
  const agy = createFakeAgy((method, _params, self) => {
    if (method === "prompt") {
      self.emit(
        updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "half an" } }),
      );
      return waitUntil(() => self.isHeard(), "the words heard").then(() => ({ kind: "ended" }));
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => resultsOf(harness.emitted).length === 1);
  stdin.end();
  await running;

  const said = JSON.stringify(resultsOf(harness.emitted));
  expect(said).toContain("killed");
  expect(said).not.toContain("signed in");
});

test("an SDK MCP call agy was waiting on is answered when agy dies mid-turn", async () => {
  let forward: SdkMessageForwarder | undefined;
  let isCallSettled = false;
  const prompt = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt" && forward !== undefined) {
      void forward("ccd_session", { jsonrpc: "2.0", id: 9, method: "tools/call", params: {} })
        .then(() => {
          isCallSettled = true;
        })
        .catch((error: unknown) => {
          reportError(error);
        });
      return prompt.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: [],
    agy,
    onBridgeForward: (bridgeForward: SdkMessageForwarder): void => {
      forward = bridgeForward;
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_session"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Use a Desktop tool" } });
  await waitUntil(() => findMcpRequestId(harness.emitted) !== undefined);
  agy.closeIncoming();
  prompt.resolve({ kind: "ended" });
  await waitUntil(() => isCallSettled);
  await waitUntil(() => resultsOf(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(isCallSettled).toBe(true);
});
