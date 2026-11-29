import { afterAll, expect, test } from "bun:test";
import { peerPathExists } from "../adapters/host-files/peer-files.adapter.ts";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
import { peerMessage, receivePeerReceipt, sendPeerLines } from "./_acp-peer-scene.ts";
import { type SceneOptions, startPeerSession, TURN_END } from "./_acp-peer-session-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

const TIMEOUT_MS = 100;

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => Bun.$`rm -rf ${root}`.quiet()));
});

function startSession(options: SceneOptions): ReturnType<typeof startPeerSession> {
  return startPeerSession(process.pid, {
    ...options,
    trackRoot: (root: string): void => {
      roots.push(root);
    },
  });
}

const TOOL_ID = "foreground-build";
const TOOL_ORDER = ["tool_use", "tool_result", "peer"];

function toolAndPeerOrder(lines: readonly JsonRecord[]): readonly string[] {
  return lines.flatMap((line) => {
    if (line.type === "user" && recordField(line, "origin")?.kind === "peer") {
      return ["peer"];
    }
    if (line.type !== "user" && line.type !== "assistant") {
      return [];
    }
    return arrayField(recordField(line, "message"), "content")
      .filter(isJsonRecord)
      .map((block) => block.type)
      .filter((kind) => kind === "tool_use" || kind === "tool_result");
  });
}

function transcriptRecords(lines: readonly string[]): readonly JsonRecord[] {
  return lines.map((line): unknown => JSON.parse(line)).filter(isJsonRecord);
}

function foregroundBuild(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: TOOL_ID,
    title: "build",
    kind: "execute",
    status: "in_progress",
  });
}

test("a peer steers immediately but stays behind the foreground tool result on Desktop and disk", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    canSteer: true,
    timeoutMs: TIMEOUT_MS,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    world.agy.emit(foregroundBuild());
    await waitUntil(() => world.harness.emitted.some((line) => JSON.stringify(line).includes(TOOL_ID)));
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "steer-busy", "what do you see?"),
      "",
    ]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "delivered"],
        ["orig_msg_id", "steer-busy"],
      ]),
    );
    expect(world.agy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(2);
    expect(toolAndPeerOrder(world.harness.emitted)).not.toContain("peer");
    expect(toolAndPeerOrder(transcriptRecords(world.harness.transcriptLines))).not.toContain("peer");

    world.agy.emit(
      updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: TOOL_ID, status: "completed" }),
    );
    await waitUntil(() => toolAndPeerOrder(world.harness.emitted).includes("peer"));
    expect(toolAndPeerOrder(world.harness.emitted)).toEqual(TOOL_ORDER);
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
  expect(toolAndPeerOrder(transcriptRecords(world.harness.transcriptLines))).toEqual(TOOL_ORDER);
});

test("a peer steered during a foreground tool whose line cannot be saved is dropped and never reaches agy", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    canSteer: true,
    timeoutMs: TIMEOUT_MS,
    isTranscriptBroken: true,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    world.agy.emit(foregroundBuild());
    await waitUntil(() => world.harness.emitted.some((line) => JSON.stringify(line).includes(TOOL_ID)));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "steer-lost", "lost?"), ""]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "dropped"],
        ["orig_msg_id", "steer-lost"],
      ]),
    );
    expect(world.agy.calls.filter((call) => call.method === "session/prompt")).toHaveLength(1);
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});

test("an expired peer entry is removed from the transcript while the earlier turn is still running", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({ firstPrompt: firstPrompt.promise, timeoutMs: TIMEOUT_MS });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "hold" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    await sendPeerLines(world.socketPath, [world.auth, peerMessage(world.root, "expires", "expired"), ""]);
    expect((await sender.receipt).status).toBe("dropped");
    const queued = world.harness.transcriptLines
      .map((line): unknown => JSON.parse(line))
      .filter(isJsonRecord)
      .filter((line) => line.type === "queue-operation");
    expect(queued.map((line) => line.operation)).toEqual(["enqueue", "remove"]);
    expect(queued[0]?.commandUuid).toBe(queued[1]?.commandUuid);
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});

test("signal shutdown removes the record after an in-flight busy write", async () => {
  const shutdown = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const world = await startSession({
    shutdown: shutdown.promise,
    beforeBusyWrite: (): Promise<void> => {
      entered.resolve();
      return release.promise;
    },
  });
  try {
    world.stdin.push({ type: "user", message: { role: "user", content: "hold record write" } });
    await entered.promise;
    shutdown.resolve();
    const hasExitedEarly = await Promise.race([
      world.running.then(() => true),
      Bun.sleep(TIMEOUT_MS).then(() => false),
    ]);
    expect(hasExitedEarly).toBe(false);
  } finally {
    release.resolve();
    world.stdin.end();
    await world.running;
  }
  expect(peerPathExists(world.recordPath)).toBe(false);
  expect(world.agy.calls.some((call) => call.method === "session/prompt")).toBe(false);
});

test("a human next message and a peer message arriving during a turn both steer immediately without queueing", async () => {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const world = await startSession({
    firstPrompt: firstPrompt.promise,
    canSteer: true,
    timeoutMs: TIMEOUT_MS,
  });
  const sender = await receivePeerReceipt(world.root);
  try {
    world.stdin.push({ type: "user", uuid: "turn-1", message: { role: "user", content: "run a command" } });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "session/prompt"));
    world.stdin.push({
      type: "user",
      uuid: "human-steered",
      priority: "next",
      message: { role: "user", content: "immediate human follow-up" },
    });
    await sendPeerLines(world.socketPath, [
      world.auth,
      peerMessage(world.root, "peer-after-human", "status check?"),
      "",
    ]);
    expect(await sender.receipt).toMatchObject(
      wireObject([
        ["status", "delivered"],
        ["orig_msg_id", "peer-after-human"],
      ]),
    );
    world.stdin.push(
      controlLine(
        "cancel-human",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", "human-steered"],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(world.harness.emitted, "cancel-human") !== undefined);
    const reply = recordField(
      recordField(findControlReply(world.harness.emitted, "cancel-human"), "response"),
      "response",
    );
    expect(reply?.cancelled).toBe(false);
    const expectedSteeredPrompts = 3;
    const prompts = world.agy.calls.filter((call) => call.method === "session/prompt");
    expect(prompts).toHaveLength(expectedSteeredPrompts);
    expect(JSON.stringify(prompts[1]?.params.prompt)).toContain("immediate human follow-up");
    expect(JSON.stringify(prompts[2]?.params.prompt)).toContain("status check?");
  } finally {
    sender.close();
    firstPrompt.resolve(TURN_END);
    world.stdin.end();
    await world.running;
  }
});
