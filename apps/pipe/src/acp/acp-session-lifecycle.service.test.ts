import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  findMcpRequestId,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Lifecycle tests for `seatd-pipe --acp`: the `<pid>.json` record lives from startup to EOF whether or not `agy`
 * opened; a failed open closes the agent it started and the next turn tries again; a dead `agy` releases the SDK
 * MCP calls it was waiting on.
 */

function healthyAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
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

function resultsOf(emitted: readonly JsonRecord[]): readonly JsonRecord[] {
  return emitted.filter((line) => line.type === "result");
}

test("writes <pid>.json before agy answers initialize and removes it at EOF though agy never opened", async () => {
  const initialize = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "initialize") {
      return initialize.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--session-id=desktop-1"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => agy.calls.some((call) => call.method === "initialize"));
  const recordsBeforeAgy = [...harness.records];
  initialize.resolve({ kind: "refused", code: -32_603, message: "agy crashed" });
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.end();
  await running;

  expect(recordsBeforeAgy).toEqual([{ isBusy: false, sessionId: "desktop-1" }]);
  expect(harness.wasRemoved()).toBe(true);
});

test("a failed open closes the agent it started, and the next turn starts agy again", async () => {
  const broken = createFakeAgy((method) => {
    if (method === "initialize") {
      return { kind: "refused", code: -32_603, message: "agy lock busy" };
    }
    return { kind: "result", result: {} };
  });
  let isBrokenClosed = false;
  const brokenConnection: AcpConnection = {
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
      return Promise.resolve({ connection: spawnOrder.shift() ?? healthy.connection, reason: "" });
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
  expect(healthy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
});

test("an SDK MCP call agy was waiting on is answered when agy dies mid-turn", async () => {
  let forward: SdkMessageForwarder | undefined;
  let isCallSettled = false;
  const prompt = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt" && forward !== undefined) {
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
  await waitUntil(() => isCallSettled);
  prompt.resolve({ kind: "ended" });
  await waitUntil(() => resultsOf(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(isCallSettled).toBe(true);
});
