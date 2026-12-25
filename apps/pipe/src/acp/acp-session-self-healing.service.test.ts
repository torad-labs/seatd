import { expect, test } from "bun:test";
import { ARGON, loseAgy, NEON } from "./_acp-adopt-helpers.ts";
import { askedOf } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpMcpServer, AcpSessionDeps, AgentAnswer, SdkMessageForwarder } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Self-healing tests for `seatd-pipe --agy`: bounded SDK MCP forward timeouts, manifest rollback on a server change
 * that could not be made, and another `agy` started when one is lost, for messages, controls (`set_model`) and MCP
 * operations (`mcp_set_servers`, `mcp_reconnect`).
 */

const JSON_RPC_INTERNAL_ERROR = -32_603;
const NEON_ARG = `--model=${NEON}`;
const SHORT_MCP_TIMEOUT_MS = 25;
const MCP_RPC_ID = 19;

test("an MCP call Desktop never answers fails as timed out, and Desktop is told to drop it", async () => {
  let forward: SdkMessageForwarder | undefined;
  const agy = recoveringAgent("none");
  const harness = createSessionHarness({
    argv: [NEON_ARG],
    agy,
    onBridgeForward: (fn: SdkMessageForwarder): void => {
      forward = fn;
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, mcpCallTimeoutMs: SHORT_MCP_TIMEOUT_MS }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && forward !== undefined);
  const pending = forward?.("ccd_turn", {
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    method: "tools/call",
    params: {},
  });
  const reply = await pending;
  const forwardedId = findMcpRequestId(harness.emitted);
  stdin.end();
  await running;

  expect(reply).toMatchObject({
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    error: { code: JSON_RPC_INTERNAL_ERROR, message: expect.stringContaining("timed out") },
  });
  expect(harness.emitted).toContainEqual(
    wireObject([
      ["type", "control_cancel_request"],
      ["request_id", forwardedId],
    ]),
  );
});

/** An `agy` that answers each message, or is lost with the first one it is given. */
function recoveringAgent(failure: "prompt" | "none"): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      if (failure === "prompt") {
        self.closeIncoming();
        return { kind: "ended" };
      }
      self.emit(
        updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "revived" } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

test("an agy lost with a message has it given again, with the same instructions, to an agy at the settings chosen before and after", async () => {
  const first = recoveringAgent("prompt");
  const retry = recoveringAgent("none");
  const replacement = recoveringAgent("none");
  const connections = [first.connection, retry.connection, replacement.connection];
  const harness = createSessionHarness({
    argv: [NEON_ARG],
    agy: first,
    claudeMemory: [{ path: "/home/u/.claude/CLAUDE.md", type: "User", text: "Keep calm." }],
  });
  const deps = {
    ...harness.deps,
    startAgy: () => ({ connection: connections.shift(), reason: "no more children" }),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("effort-pre", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  await loseAgy(harness, retry);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the model's answer");
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Go on" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-pre")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  expect([first, retry, replacement].map(wordsGiven)).toEqual([["Hello"], ["Hello"], ["Go on"]]);
  for (const agy of [first, retry, replacement]) {
    expect(agy.briefs.at(-1)).toContain("Keep calm.");
    expect(askedOf(agy, "effort").at(-1)).toBe("high");
  }
  expect(askedOf(retry, "model").at(-1)).toBe("gemini-4-neon");
  expect(askedOf(replacement, "model").at(-1)).toBe("gemini-4-argon");
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results.map((line) => line.is_error)).toEqual([false, false]);
});

/** What the person said, message by message, as `agy` was given it. */
function wordsGiven(agy: FakeAgy): readonly string[] {
  return agy.calls
    .filter((call) => call.method === "prompt")
    .map((call) =>
      arrayField(call.params, "prompt")
        .filter(isJsonRecord)
        .map((block) => stringField(block, "text") ?? "")
        .join(""),
    );
}

test.each(["mcp_reconnect", "mcp_set_servers"])(
  "with agy lost and none to replace it, %s is answered as an error that says why",
  async (subtype) => {
    const agy = recoveringAgent("none");
    const connections = [agy.connection];
    const harness = createSessionHarness({ argv: [NEON_ARG], agy });
    const deps = {
      ...harness.deps,
      startAgy: () => ({ connection: connections.shift(), reason: "replacement unavailable" }),
    };
    const stdin = createLineStream();
    const running = runAcpSession(deps, stdin.iterable);
    stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["qnew"] }));
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
    await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
    await loseAgy(harness, agy);
    stdin.push(controlLine("refresh", { subtype, sdkMcpServers: ["qnew"], serverName: "qnew" }));
    await waitUntil(() => findControlReply(harness.emitted, "refresh") !== undefined);
    stdin.end();
    await running;
    expect(findControlReply(harness.emitted, "refresh")).toMatchObject({
      response: { subtype: "error", error: expect.stringContaining("replacement unavailable") },
    });
  },
);

test("servers changed while a lost agy's transcript is still read to its end are those the next agy starts with", async () => {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const lost = createFakeAgy((method) => {
    if (method === "prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const connections = [lost.connection, recoveringAgent("none").connection];
  const { wakeup, looks } = countedWakeup();
  const harness = createSessionHarness({ argv: [NEON_ARG], agy: lost, wakeupWatch: wakeup.port });
  const registeredAtStart: (readonly string[])[] = [];
  const deps = {
    ...harness.deps,
    startAgy: () => {
      registeredAtStart.push((harness.registrations.at(-1) ?? []).map((server) => server.name));
      return { connection: connections.shift(), reason: "no more children" };
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  // A message that is not the person's own is not given again, so its turn ends with the lost agy's last look.
  stdin.push({ type: "user", uuid: "u-1", seatdInbox: true, message: { role: "user", content: "Hello" } });
  await waitUntil(() => lost.calls.some((call) => call.method === "prompt"));
  const release = wakeup.holdLooks();
  const before = looks();
  lost.closeIncoming();
  prompt.resolve({ kind: "ended" });
  await waitUntil(() => looks() > before, "the lost agy's last look");
  stdin.push(controlLine("refresh", { subtype: "mcp_set_servers", sdkMcpServers: ["qnew"] }));
  release();
  await waitUntil(() => findControlReply(harness.emitted, "refresh") !== undefined);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Go on" } });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "refresh")).toMatchObject({
    response: { subtype: "success", response: { added: ["qnew"] } },
  });
  expect(registeredAtStart).toEqual([[], ["qnew"]]);
});

test("a server change that cannot be registered is an error and leaves the servers as they were", async () => {
  const agy = recoveringAgent("none");
  const harness = createSessionHarness({ argv: [NEON_ARG], agy });
  const folder: { isFull: boolean } = { isFull: false };
  const deps: AcpSessionDeps = {
    ...harness.deps,
    agyRegistration: {
      write: (servers: readonly AcpMcpServer[]): void => {
        if (folder.isFull) {
          throw new Error("no space left on device");
        }
        harness.deps.agyRegistration.write(servers);
      },
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: wireObject([["qdesk", { toolsListResult: { tools: [{ name: "keep_me" }] } }]]),
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  folder.isFull = true;
  stdin.push(controlLine("set-refuse", { subtype: "mcp_set_servers", sdkMcpServers: ["qnew"] }));
  stdin.push(controlLine("status-after-refuse", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, "status-after-refuse") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "set-refuse")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("no space left on device") },
  });
  const status = JSON.stringify(findControlReply(harness.emitted, "status-after-refuse"));
  expect(status).toContain("keep_me");
  expect(status).not.toContain("qnew");
});
